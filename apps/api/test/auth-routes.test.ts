import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import { buildApp } from '../src/app.ts';
import {
  accounts,
  emailTokens,
  memberships,
  sessions,
  userAccounts,
  users,
} from '../src/db/index.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { hashSecretToken } from '../src/modules/auth/secret-token.ts';
import { withMember } from '../src/modules/auth/with-member.ts';
import { captureLogs, type LogCapture } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-019: маршруты регистрации, подтверждения почты, входа, сброса пароля, сессий
// и обёртка withMember. База: PGlite с ролями и миграциями продукта, письма: заглушка в памяти.

// Обёртка над настоящим verify из argon2: запоминает хеши, по которым шла проверка пароля.
// Сама проверка остаётся настоящей. Нужна тесту «нет почты: хеш всё равно считается»:
// он проверяет факт расчёта argon2, а не время ответа (замер времени падал под нагрузкой).
const argon2Verify = vi.hoisted(() => ({ hashes: [] as string[] }));
vi.mock('@node-rs/argon2', async (importOriginal) => {
  const original = await importOriginal<typeof import('@node-rs/argon2')>();
  return {
    ...original,
    verify: (...args: Parameters<typeof original.verify>) => {
      argon2Verify.hashes.push(String(args[0]));
      return original.verify(...args);
    },
  };
});

const ORIGIN = 'https://cabinet.example.test';
const PASSWORD = 'пароль-для-теста-1';
const SESSION_RE = /__Host-session=([A-Za-z0-9_-]{43})/;

let database: ProductTestDatabase;
let opened: FastifyInstance[] = [];
let emailCounter = 0;

// Прогрев со своим пределом 120 с: первый запрос загружает маршруты, argon2 и прогревает
// PGlite; под нагрузкой (параллельные файлы) это дольше обычного предела одного теста.
beforeAll(async () => {
  database = await createProductTestDatabase();
  const warmUp = newApp();
  await register(warmUp.app, newEmail());
  await warmUp.app.close();
  opened = [];
}, 120_000);

afterAll(async () => {
  await database.close();
});

afterEach(async () => {
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

// Новая почта на каждый вызов: тесты делят одну базу.
function newEmail(): string {
  emailCounter += 1;
  return `user${emailCounter}@example.test`;
}

type TestApp = { app: FastifyInstance; mailer: MemoryMailer; logs: LogCapture };

// Своё приложение на каждый тест: у каждого свои счётчики ограничения частоты.
function newApp(): TestApp {
  const mailer = new MemoryMailer();
  const logs = captureLogs();
  const app = buildApp({
    logLevel: 'trace',
    logStream: logs.stream,
    cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Тестовый сервис', mailer },
  });
  opened.push(app);
  return { app, mailer, logs };
}

type PostOptions = { cookie?: string; ip?: string; origin?: string | null };

function post(
  app: FastifyInstance,
  url: string,
  payload: object,
  options: PostOptions = {},
): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {};
  if (options.origin !== null) {
    headers['origin'] = options.origin ?? ORIGIN;
  }
  if (options.cookie !== undefined) {
    headers['cookie'] = options.cookie;
  }
  return app.inject({
    method: 'POST',
    url,
    payload,
    headers,
    remoteAddress: options.ip ?? '127.0.0.1',
  });
}

function getMe(app: FastifyInstance, cookie?: string): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'GET',
    url: '/api/me',
    headers: cookie === undefined ? {} : { cookie },
  });
}

function setCookieOf(response: LightMyRequestResponse): string {
  const header = response.headers['set-cookie'];
  return Array.isArray(header) ? header.join('\n') : (header ?? '');
}

// Cookie сессии из ответа в виде для заголовка Cookie следующего запроса.
function sessionCookieOf(response: LightMyRequestResponse): string {
  const match = SESSION_RE.exec(setCookieOf(response));
  if (match === null) {
    throw new Error('в ответе нет cookie сессии');
  }
  return `__Host-session=${match[1]}`;
}

function sessionIdOf(cookie: string): string {
  return cookie.slice('__Host-session='.length);
}

// Токен из последнего письма этому адресу со ссылкой на путь кабинета.
function tokenFromLetter(mailer: MemoryMailer, to: string, path: string): string {
  const letters = mailer.sent.filter((letter) => letter.to === to);
  const pattern = new RegExp(`${ORIGIN}${path}#token=([A-Za-z0-9_-]{43})`);
  const match = pattern.exec(letters.at(-1)?.text ?? '');
  if (match?.[1] === undefined) {
    throw new Error('в письме нет ссылки');
  }
  return match[1];
}

async function register(app: FastifyInstance, email: string, password = PASSWORD) {
  const response = await post(app, '/api/auth/register', { email, password, consent: true });
  expect(response.statusCode).toBe(200);
}

// Зарегистрировать, подтвердить почту и вернуть cookie сессии.
async function registerVerified(test: TestApp, email: string): Promise<string> {
  await register(test.app, email);
  const token = tokenFromLetter(test.mailer, email, '/verify-email');
  const response = await post(test.app, '/api/auth/verify-email', { token });
  expect(response.statusCode).toBe(200);
  return sessionCookieOf(response);
}

async function userIdOf(email: string): Promise<string> {
  const [row] = await database.db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email));
  if (row === undefined) {
    throw new Error('нет пользователя');
  }
  return row.id;
}

async function sessionRows(userId: string) {
  return database.db.select().from(sessions).where(eq(sessions.userId, userId));
}

const EMAIL_SENT = { status: 'email_sent' };

describe('POST /api/auth/register', () => {
  it('создаёт пользователя (почта в нижнем регистре), аккаунт с владельцем и письмо со ссылкой', async () => {
    const test = newApp();
    const email = newEmail();

    const response = await post(test.app, '/api/auth/register', {
      email: `  ${email.toUpperCase()} `,
      password: PASSWORD,
      consent: true,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(EMAIL_SENT);
    const [user] = await database.db.select().from(users).where(eq(users.email, email));
    expect(user?.emailVerifiedAt).toBeNull();
    expect(user?.passwordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    const members = await database.db
      .select({ role: memberships.role })
      .from(memberships)
      .where(eq(memberships.userId, user?.id ?? ''));
    expect(members).toEqual([{ role: 'owner' }]);

    const token = tokenFromLetter(test.mailer, email, '/verify-email');
    expect(test.mailer.sent.at(-1)?.subject).toContain('Тестовый сервис');
    const [stored] = await database.db
      .select()
      .from(emailTokens)
      .where(eq(emailTokens.userId, user?.id ?? ''));
    expect(stored?.kind).toBe('verify');
    expect(stored?.tokenHash).toBe(hashSecretToken(token));
    const hours = ((stored?.expiresAt.getTime() ?? 0) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
  });

  it('занятая почта (в другом регистре): тот же ответ, письма о регистрации нет, второго пользователя нет', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const lettersBefore = test.mailer.sent.length;

    const response = await post(test.app, '/api/auth/register', {
      email: email.toUpperCase(),
      password: 'другой-пароль-123',
      consent: true,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(EMAIL_SENT);
    const rows = await database.db.select().from(users).where(eq(users.email, email));
    expect(rows).toHaveLength(1);
    // Владельцу почты уходит письмо «кто-то пытался зарегистрироваться», без ссылки с токеном.
    const letters = test.mailer.sent.slice(lettersBefore);
    expect(letters).toHaveLength(1);
    expect(letters[0]?.to).toBe(email);
    expect(letters[0]?.text).not.toMatch(/#token=/);
  });

  it.each([
    ['пароль короче 10 символов', { email: 'short@example.test', password: '123456789' }],
    ['пароль длиннее 256 символов', { email: 'long@example.test', password: 'я'.repeat(257) }],
    ['не почта', { email: 'not-an-email', password: PASSWORD }],
    ['почта длиннее 254 символов', { email: `${'a'.repeat(250)}@x.test`, password: PASSWORD }],
    ['нет пароля', { email: 'nopass@example.test' }],
  ])('%s: 400, пользователь не создан', async (_name, payload) => {
    const test = newApp();

    const response = await post(test.app, '/api/auth/register', payload);

    expect(response.statusCode).toBe(400);
    expect(test.mailer.sent).toHaveLength(0);
  });

  it('сбой отправки письма: тот же ответ, в журнале постоянный текст без адреса', async () => {
    const logs = captureLogs();
    const failingMailer = {
      send: async () => {
        throw new Error('сервис писем недоступен для broken@example.test');
      },
    };
    const app = buildApp({
      logLevel: 'info',
      logStream: logs.stream,
      cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Т', mailer: failingMailer },
    });
    opened.push(app);
    const email = newEmail();

    const response = await post(app, '/api/auth/register', {
      email,
      password: PASSWORD,
      consent: true,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(EMAIL_SENT);
    expect(logs.text()).toContain('письмо не отправлено');
    expect(logs.text()).not.toContain(email);
    expect(logs.text()).not.toContain('broken@example.test');
  });

  it('тело 1 МБ с массивом: отказ быстро, без разбора схемой', async () => {
    const test = newApp();
    const payload = { email: 'big@example.test', password: PASSWORD, list: Array(250_000).fill(1) };
    const started = performance.now();

    const response = await post(test.app, '/api/auth/register', payload);

    expect(response.statusCode).toBe(413);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('POST /api/auth/verify-email', () => {
  it('гасит токен, отмечает почту подтверждённой и создаёт сессию с cookie', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const token = tokenFromLetter(test.mailer, email, '/verify-email');

    const response = await post(test.app, '/api/auth/verify-email', { token });

    expect(response.statusCode).toBe(200);
    const cookie = setCookieOf(response);
    expect(cookie).toMatch(/^__Host-session=[A-Za-z0-9_-]{43}; /);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('Max-Age=2592000');
    const userId = await userIdOf(email);
    const [user] = await database.db.select().from(users).where(eq(users.id, userId));
    expect(user?.emailVerifiedAt).not.toBeNull();
    // В базе только SHA-256 идентификатора, срок 30 дней, текущий аккаунт выбран.
    const [session] = await sessionRows(userId);
    const sessionId = sessionIdOf(sessionCookieOf(response));
    expect(session?.idHash).toBe(hashSecretToken(sessionId));
    expect(session?.currentAccountId).not.toBeNull();
    const days = ((session?.expiresAt.getTime() ?? 0) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);
  });

  it('токен гасится одним UPDATE ... used_at is null and expires_at > now() returning', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const token = tokenFromLetter(test.mailer, email, '/verify-email');
    const start = database.queries.length;

    await post(test.app, '/api/auth/verify-email', { token });

    const update = database.queries
      .slice(start)
      .find((query) => /^update "email_tokens"/.test(query.sql));
    expect(update?.sql).toMatch(/"used_at" is null/);
    expect(update?.sql).toMatch(/"expires_at" > now\(\)/);
    expect(update?.sql).toMatch(/returning "user_id"/);
    expect(update?.params).toContain(hashSecretToken(token));
  });

  it('второй раз тот же токен: 400 invalid_token, новой сессии нет', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const token = tokenFromLetter(test.mailer, email, '/verify-email');
    await post(test.app, '/api/auth/verify-email', { token });

    const again = await post(test.app, '/api/auth/verify-email', { token });

    expect(again.statusCode).toBe(400);
    expect(again.json()).toEqual({ error: 'invalid_token' });
    expect(setCookieOf(again)).toBe('');
    expect(await sessionRows(await userIdOf(email))).toHaveLength(1);
  });

  it('просроченный токен: 400 invalid_token', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const token = tokenFromLetter(test.mailer, email, '/verify-email');
    await database.db
      .update(emailTokens)
      .set({ expiresAt: sql`now() - interval '1 minute'` })
      .where(eq(emailTokens.tokenHash, hashSecretToken(token)));

    const response = await post(test.app, '/api/auth/verify-email', { token });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'invalid_token' });
  });

  it('выдуманный токен верного вида: 400 invalid_token', async () => {
    const test = newApp();

    const response = await post(test.app, '/api/auth/verify-email', { token: 'A'.repeat(43) });

    expect(response.json()).toEqual({ error: 'invalid_token' });
  });

  it('токен сброса пароля не подтверждает почту', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);
    await post(test.app, '/api/auth/request-password-reset', { email });
    const resetToken = tokenFromLetter(test.mailer, email, '/reset-password');

    const response = await post(test.app, '/api/auth/verify-email', { token: resetToken });

    expect(response.statusCode).toBe(400);
  });
});

describe('POST /api/auth/resend-verification', () => {
  it('новый токен гасит прежний, ответ «письмо отправлено»', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const oldToken = tokenFromLetter(test.mailer, email, '/verify-email');

    const response = await post(test.app, '/api/auth/resend-verification', { email });

    expect(response.json()).toEqual(EMAIL_SENT);
    const newToken = tokenFromLetter(test.mailer, email, '/verify-email');
    expect(newToken).not.toBe(oldToken);
    const old = await post(test.app, '/api/auth/verify-email', { token: oldToken });
    expect(old.statusCode).toBe(400);
    const fresh = await post(test.app, '/api/auth/verify-email', { token: newToken });
    expect(fresh.statusCode).toBe(200);
  });

  it('неизвестная и уже подтверждённая почта: тот же ответ, письма нет', async () => {
    const test = newApp();
    const verified = newEmail();
    await registerVerified(test, verified);
    const lettersBefore = test.mailer.sent.length;

    const unknown = await post(test.app, '/api/auth/resend-verification', { email: newEmail() });
    const already = await post(test.app, '/api/auth/resend-verification', { email: verified });

    expect([unknown.statusCode, already.statusCode]).toEqual([200, 200]);
    expect(unknown.json()).toEqual(EMAIL_SENT);
    expect(already.json()).toEqual(EMAIL_SENT);
    expect(test.mailer.sent).toHaveLength(lettersBefore);
  });
});

describe('POST /api/auth/login', () => {
  it('до подтверждения почты: 403 email_not_verified, сессии нет', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);

    const response = await post(test.app, '/api/auth/login', { email, password: PASSWORD });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'email_not_verified' });
    expect(setCookieOf(response)).toBe('');
  });

  it('до подтверждения с неверным паролем: обычный отказ, без подсказки о почте', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);

    const response = await post(test.app, '/api/auth/login', {
      email,
      password: 'неверный-пароль',
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'invalid_credentials' });
  });

  it('верные почта (в любом регистре) и пароль: 200 и новая сессия', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);

    const response = await post(test.app, '/api/auth/login', {
      email: ` ${email.toUpperCase()}`,
      password: PASSWORD,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    const me = await getMe(test.app, sessionCookieOf(response));
    expect(me.statusCode).toBe(200);
  });

  it('нет почты и неверный пароль: одинаковые код и тело ответа', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);

    const wrong = await post(test.app, '/api/auth/login', { email, password: 'неверный-пароль' });
    const missing = await post(test.app, '/api/auth/login', {
      email: newEmail(),
      password: 'неверный-пароль',
    });

    expect(wrong.statusCode).toBe(401);
    expect(missing.statusCode).toBe(401);
    expect(missing.body).toBe(wrong.body);
    expect(setCookieOf(missing)).toBe('');
  });

  // Было: сравнение времени ответов (missing > wrong * 0.5), падало под нагрузкой машины
  // (рекомендация 6 reviewer TASK-025). Стало: проверяется сам факт расчёта argon2 — тот же
  // смысл («нет почты» тоже тратит время на argon2 verify), без зависимости от нагрузки.
  it('нет почты: хеш всё равно считается (argon2 verify по фиктивному хешу, как при неверном пароле)', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);

    argon2Verify.hashes.length = 0;
    const wrong = await post(test.app, '/api/auth/login', { email, password: 'неверный-пароль' });
    const wrongHashes = [...argon2Verify.hashes];
    argon2Verify.hashes.length = 0;
    const missing = await post(test.app, '/api/auth/login', {
      email: newEmail(),
      password: 'неверный-пароль',
    });
    const missingHashes = [...argon2Verify.hashes];

    expect(wrong.statusCode).toBe(401);
    expect(missing.statusCode).toBe(401);
    // Неверный пароль: одна проверка argon2 по хешу пользователя.
    expect(wrongHashes).toHaveLength(1);
    // Нет почты: тоже ровно одна проверка argon2, по настоящему хешу argon2id
    // с теми же параметрами (иначе время расчёта было бы другим), но не по хешу пользователя.
    expect(missingHashes).toHaveLength(1);
    const [missingHash = ''] = missingHashes;
    const [wrongHash = ''] = wrongHashes;
    expect(missingHash).toMatch(/^\$argon2id\$/);
    expect(missingHash).not.toBe(wrongHash);
    const params = (hash: string) => hash.split('$').slice(1, 4).join('$');
    expect(params(missingHash)).toBe(params(wrongHash));
  });

  it('каждый вход: новая сессия; прежняя сессия из cookie удаляется', async () => {
    const test = newApp();
    const email = newEmail();
    const first = await registerVerified(test, email);

    const response = await post(
      test.app,
      '/api/auth/login',
      { email, password: PASSWORD },
      { cookie: first },
    );

    const second = sessionCookieOf(response);
    expect(second).not.toBe(first);
    expect((await getMe(test.app, first)).statusCode).toBe(401);
    expect((await getMe(test.app, second)).statusCode).toBe(200);
  });

  it('пользователь без аккаунта (сбой при регистрации): аккаунт досоздаётся при входе', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);
    const userId = await userIdOf(email);
    // Удаляем аккаунт суперпользователем: членство и указатель уходят каскадом.
    const [membership] = await database.db
      .select({ accountId: memberships.accountId })
      .from(memberships)
      .where(eq(memberships.userId, userId));
    await database.db.delete(accounts).where(eq(accounts.id, membership?.accountId ?? ''));

    const response = await post(test.app, '/api/auth/login', { email, password: PASSWORD });

    expect(response.statusCode).toBe(200);
    const me = await getMe(test.app, sessionCookieOf(response));
    const body = me.json<{ accounts: unknown[]; currentAccount: { role: string } }>();
    expect(body.accounts).toHaveLength(1);
    expect(body.currentAccount.role).toBe('owner');
  });

  it('5 неудач на почту: 429 даже с верным паролем; другая почта с того же IP входит', async () => {
    const test = newApp();
    const email = newEmail();
    const other = newEmail();
    await registerVerified(test, email);
    await registerVerified(test, other);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await post(test.app, '/api/auth/login', { email, password: 'неверный-1' });
      expect(response.statusCode).toBe(401);
    }

    const blocked = await post(test.app, '/api/auth/login', { email, password: PASSWORD });
    const otherLogin = await post(test.app, '/api/auth/login', {
      email: other,
      password: PASSWORD,
    });

    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ error: 'too_many_requests' });
    expect(otherLogin.statusCode).toBe(200);
  });

  it('20 неудач с одного IP по разным почтам: 429 с этого IP, другой IP входит', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await post(
        test.app,
        '/api/auth/login',
        { email: newEmail(), password: 'неверный-1' },
        { ip: '10.0.0.1' },
      );
    }

    const blocked = await post(
      test.app,
      '/api/auth/login',
      { email, password: PASSWORD },
      { ip: '10.0.0.1' },
    );
    const otherIp = await post(
      test.app,
      '/api/auth/login',
      { email, password: PASSWORD },
      { ip: '10.0.0.2' },
    );

    expect(blocked.statusCode).toBe(429);
    expect(otherIp.statusCode).toBe(200);
  });
});

// Н-1 (docs/security/TASK-019.md): одновременные попытки входа не обходят предел.
describe('ограничение частоты входа: одновременные запросы', () => {
  it('30 одновременных неверных входов на одну почту: не больше 5 проверок, верный пароль в пачке 429', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);
    const attempts = Array.from({ length: 30 }, (_, index) =>
      post(
        test.app,
        '/api/auth/login',
        { email, password: index === 29 ? PASSWORD : `неверный-${index}` },
        { ip: `10.1.0.${index + 1}` },
      ),
    );

    const codes = (await Promise.all(attempts)).map((response) => response.statusCode);

    expect(codes.filter((code) => code === 401).length).toBeLessThanOrEqual(5);
    expect(codes.filter((code) => code === 429).length).toBeGreaterThanOrEqual(25);
    expect(codes[29]).toBe(429);
  });

  it('40 одновременных неверных входов с одного IP по разным почтам: не больше 20 проверок', async () => {
    const test = newApp();
    const attempts = Array.from({ length: 40 }, () =>
      post(
        test.app,
        '/api/auth/login',
        { email: newEmail(), password: 'неверный-пароль' },
        { ip: '10.2.0.1' },
      ),
    );

    const codes = (await Promise.all(attempts)).map((response) => response.statusCode);

    expect(codes.filter((code) => code === 401).length).toBeLessThanOrEqual(20);
    expect(codes.filter((code) => code === 429).length).toBeGreaterThanOrEqual(20);
  });

  it('удачный вход не тратит предел: 10 удачных входов подряд, потом неверный пароль даёт 401', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await post(test.app, '/api/auth/login', { email, password: PASSWORD });
      expect(response.statusCode).toBe(200);
    }

    const wrong = await post(test.app, '/api/auth/login', { email, password: 'неверный-1' });

    expect(wrong.statusCode).toBe(401);
  });

  // Л-1: адреса IPv6 одной подсети /64 считаются одним клиентом.
  it('20 неудач с разных адресов одной подсети IPv6 /64: дальше 429, другая подсеть входит', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await post(
        test.app,
        '/api/auth/login',
        { email: newEmail(), password: 'неверный-1' },
        { ip: `2001:db8:5:6::${(attempt + 1).toString(16)}` },
      );
    }

    const sameSubnet = await post(
      test.app,
      '/api/auth/login',
      { email, password: PASSWORD },
      { ip: '2001:db8:5:6:ffff::1' },
    );
    const otherSubnet = await post(
      test.app,
      '/api/auth/login',
      { email, password: PASSWORD },
      { ip: '2001:db8:5:7::1' },
    );

    expect(sameSubnet.statusCode).toBe(429);
    expect(otherSubnet.statusCode).toBe(200);
  });
});

describe('ограничение частоты писем и регистрации', () => {
  // Н-2 (docs/security/TASK-019.md): запрос, отклонённый по IP, не трогает счётчик почты.
  it('запросы, отклонённые по IP, не тратят предел почты', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await post(
        test.app,
        '/api/auth/resend-verification',
        { email: newEmail() },
        { ip: '10.3.0.1' },
      );
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const rejected = await post(
        test.app,
        '/api/auth/request-password-reset',
        { email },
        { ip: '10.3.0.1' },
      );
      expect(rejected.statusCode).toBe(429);
    }

    // С другого IP у этой почты осталось 4 письма из 5 (одно ушло на регистрацию).
    const codes: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await post(
        test.app,
        '/api/auth/request-password-reset',
        { email },
        { ip: '10.3.0.2' },
      );
      codes.push(response.statusCode);
    }

    expect(codes).toEqual([200, 200, 200, 200, 429]);
  });

  it('больше 5 писем на одну почту за час: 429', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const codes: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await post(test.app, '/api/auth/request-password-reset', { email });
      codes.push(response.statusCode);
    }

    expect(codes).toEqual([200, 200, 200, 200, 429]);
  });

  it('больше 20 запросов писем и регистраций с одного IP за час: 429', async () => {
    const test = newApp();
    const codes: number[] = [];
    for (let attempt = 0; attempt < 21; attempt += 1) {
      const response = await post(
        test.app,
        '/api/auth/resend-verification',
        { email: newEmail() },
        { ip: '10.0.0.9' },
      );
      codes.push(response.statusCode);
    }
    const register21 = await post(
      test.app,
      '/api/auth/register',
      { email: newEmail(), password: PASSWORD, consent: true },
      { ip: '10.0.0.9' },
    );

    expect(codes.slice(0, 20).every((code) => code === 200)).toBe(true);
    expect(codes[20]).toBe(429);
    expect(register21.statusCode).toBe(429);
  });

  // Л-6 (docs/security/TASK-019.md): общий предел писем на весь сервер, сверх пределов
  // по IP и почте. Каждый запрос с новой почты и не больше 10 с одного IP: те пределы не мешают.
  it('больше 200 запросов писем за час на весь сервер: 429 с любого IP и почты', async () => {
    const test = newApp();
    const codes: number[] = [];
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const ip = `10.5.${Math.floor(attempt / 10)}.1`;
      const response = await post(
        test.app,
        '/api/auth/request-password-reset',
        { email: newEmail() },
        { ip },
      );
      codes.push(response.statusCode);
    }
    const over = await post(
      test.app,
      '/api/auth/resend-verification',
      { email: newEmail() },
      { ip: '10.6.0.1' },
    );

    expect(codes.every((code) => code === 200)).toBe(true);
    expect(over.statusCode).toBe(429);
  });
});

describe('POST /api/auth/logout', () => {
  it('удаляет сессию из базы и cookie', async () => {
    const test = newApp();
    const email = newEmail();
    const cookie = await registerVerified(test, email);

    const response = await post(test.app, '/api/auth/logout', {}, { cookie });

    expect(response.statusCode).toBe(200);
    expect(setCookieOf(response)).toMatch(/^__Host-session=; /);
    expect(setCookieOf(response)).toContain('Max-Age=0');
    expect(await sessionRows(await userIdOf(email))).toHaveLength(0);
    expect((await getMe(test.app, cookie)).statusCode).toBe(401);
  });

  it('без сессии: тоже 200', async () => {
    const test = newApp();

    const response = await post(test.app, '/api/auth/logout', {});

    expect(response.statusCode).toBe(200);
  });
});

describe('сброс пароля', () => {
  it('неизвестная почта: тот же ответ, письма нет', async () => {
    const test = newApp();

    const response = await post(test.app, '/api/auth/request-password-reset', {
      email: newEmail(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(EMAIL_SENT);
    expect(test.mailer.sent).toHaveLength(0);
  });

  it('ссылка на 1 час; сброс меняет пароль, удаляет все сессии и создаёт новую', async () => {
    const test = newApp();
    const email = newEmail();
    const firstSession = await registerVerified(test, email);
    const login = await post(test.app, '/api/auth/login', { email, password: PASSWORD });
    const secondSession = sessionCookieOf(login);

    await post(test.app, '/api/auth/request-password-reset', { email });
    const token = tokenFromLetter(test.mailer, email, '/reset-password');
    const [stored] = await database.db
      .select()
      .from(emailTokens)
      .where(and(eq(emailTokens.tokenHash, hashSecretToken(token)), eq(emailTokens.kind, 'reset')));
    const minutes = ((stored?.expiresAt.getTime() ?? 0) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(59);
    expect(minutes).toBeLessThanOrEqual(60);

    const response = await post(test.app, '/api/auth/reset-password', {
      token,
      password: 'новый-пароль-12345',
    });

    expect(response.statusCode).toBe(200);
    const newSession = sessionCookieOf(response);
    expect((await getMe(test.app, firstSession)).statusCode).toBe(401);
    expect((await getMe(test.app, secondSession)).statusCode).toBe(401);
    expect((await getMe(test.app, newSession)).statusCode).toBe(200);
    expect(await sessionRows(await userIdOf(email))).toHaveLength(1);
    const oldPassword = await post(test.app, '/api/auth/login', { email, password: PASSWORD });
    const newPassword = await post(test.app, '/api/auth/login', {
      email,
      password: 'новый-пароль-12345',
    });
    expect(oldPassword.statusCode).toBe(401);
    expect(newPassword.statusCode).toBe(200);
  });

  it('ссылка одноразовая: второй сброс тем же токеном 400 invalid_token', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);
    await post(test.app, '/api/auth/request-password-reset', { email });
    const token = tokenFromLetter(test.mailer, email, '/reset-password');
    await post(test.app, '/api/auth/reset-password', { token, password: 'новый-пароль-12345' });

    const again = await post(test.app, '/api/auth/reset-password', {
      token,
      password: 'ещё-один-пароль-1',
    });

    expect(again.statusCode).toBe(400);
    expect(again.json()).toEqual({ error: 'invalid_token' });
  });

  it('токен подтверждения почты не сбрасывает пароль', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const verifyToken = tokenFromLetter(test.mailer, email, '/verify-email');

    const response = await post(test.app, '/api/auth/reset-password', {
      token: verifyToken,
      password: 'новый-пароль-12345',
    });

    expect(response.statusCode).toBe(400);
  });

  it('новый пароль короче 10 символов: 400', async () => {
    const test = newApp();

    const response = await post(test.app, '/api/auth/reset-password', {
      token: 'A'.repeat(43),
      password: 'короткий',
    });

    expect(response.statusCode).toBe(400);
  });
});

describe('GET /api/me и POST /api/me/current-account', () => {
  it('без сессии: 401', async () => {
    const test = newApp();

    expect((await getMe(test.app)).statusCode).toBe(401);
    expect((await getMe(test.app, `__Host-session=${'A'.repeat(43)}`)).statusCode).toBe(401);
  });

  it('пользователь, аккаунты, текущий аккаунт и роль; no-store; без хеша', async () => {
    const test = newApp();
    const email = newEmail();
    const cookie = await registerVerified(test, email);
    const userId = await userIdOf(email);

    const response = await getMe(test.app, cookie);

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json<{ currentAccount: { accountId: string } }>();
    expect(body).toEqual({
      user: { id: userId, email },
      accounts: [{ accountId: body.currentAccount.accountId, name: 'Мой аккаунт', role: 'owner' }],
      currentAccount: {
        accountId: body.currentAccount.accountId,
        name: 'Мой аккаунт',
        role: 'owner',
      },
    });
    expect(response.body).not.toMatch(/argon2|hash/i);
  });

  it('истёкшая сессия: 401', async () => {
    const test = newApp();
    const email = newEmail();
    const cookie = await registerVerified(test, email);
    await database.db
      .update(sessions)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(sessions.idHash, hashSecretToken(sessionIdOf(cookie))));

    expect((await getMe(test.app, cookie)).statusCode).toBe(401);
  });

  describe('изоляция аккаунтов', () => {
    it('пользователь А не видит аккаунт Б и не переключается в него', async () => {
      const test = newApp();
      const alice = await registerVerified(test, newEmail());
      const bob = await registerVerified(test, newEmail());
      const bobAccount = (await getMe(test.app, bob)).json<{
        currentAccount: { accountId: string };
      }>().currentAccount.accountId;

      const me = await getMe(test.app, alice);
      const toBob = await post(
        test.app,
        '/api/me/current-account',
        { accountId: bobAccount },
        { cookie: alice },
      );
      const toBobUpper = await post(
        test.app,
        '/api/me/current-account',
        { accountId: bobAccount.toUpperCase() },
        { cookie: alice },
      );
      const toNothing = await post(
        test.app,
        '/api/me/current-account',
        { accountId: '99999999-9999-4999-8999-999999999999' },
        { cookie: alice },
      );

      expect(me.body).not.toContain(bobAccount);
      expect(toBob.statusCode).toBe(403);
      expect(toBobUpper.statusCode).toBe(403);
      // «Не состоит» и «нет такого аккаунта»: один ответ.
      expect(toNothing.statusCode).toBe(403);
      expect(toNothing.body).toBe(toBob.body);
      expect(toBob.body).not.toContain(bobAccount);
    });

    it('после приглашения в аккаунт Б переключение проходит, роль member', async () => {
      const test = newApp();
      const aliceEmail = newEmail();
      const alice = await registerVerified(test, aliceEmail);
      const bob = await registerVerified(test, newEmail());
      const bobAccount = (await getMe(test.app, bob)).json<{
        currentAccount: { accountId: string };
      }>().currentAccount.accountId;
      const aliceId = await userIdOf(aliceEmail);
      await database.db
        .insert(memberships)
        .values({ accountId: bobAccount, userId: aliceId, role: 'member' });
      await database.db.insert(userAccounts).values({ userId: aliceId, accountId: bobAccount });

      const response = await post(
        test.app,
        '/api/me/current-account',
        { accountId: bobAccount.toUpperCase() },
        { cookie: alice },
      );

      expect(response.statusCode).toBe(200);
      const body = response.json<{ currentAccount: unknown; accounts: unknown[] }>();
      expect(body.currentAccount).toEqual({
        accountId: bobAccount,
        name: 'Мой аккаунт',
        role: 'member',
      });
      expect(body.accounts).toHaveLength(2);
    });

    it('номер аккаунта не UUID: 400', async () => {
      const test = newApp();
      const cookie = await registerVerified(test, newEmail());

      const response = await post(
        test.app,
        '/api/me/current-account',
        { accountId: "1' or '1'='1" },
        { cookie },
      );

      expect(response.statusCode).toBe(400);
    });

    it('без сессии: 401', async () => {
      const test = newApp();

      const response = await post(test.app, '/api/me/current-account', {
        accountId: '99999999-9999-4999-8999-999999999999',
      });

      expect(response.statusCode).toBe(401);
    });
  });
});

describe('withMember: обёртка маршрутов кабинета', () => {
  // Пробный маршрут кабинета: возвращает участника и аккаунты, видимые в транзакции.
  function appWithProbe(role?: 'owner'): TestApp {
    const test = newApp();
    test.app.get('/api/probe', (request) =>
      withMember(
        request,
        async (tx, member) => {
          const visible = await tx.select({ id: accounts.id }).from(accounts);
          return { member, visible: visible.map((row) => row.id) };
        },
        role === undefined ? {} : { role },
      ),
    );
    return test;
  }

  function probe(app: FastifyInstance, cookie?: string) {
    return app.inject({
      method: 'GET',
      url: '/api/probe',
      headers: cookie === undefined ? {} : { cookie },
    });
  }

  it('без сессии: 401', async () => {
    const test = appWithProbe();

    expect((await probe(test.app)).statusCode).toBe(401);
  });

  it('работа получает участника из сессии и видит только текущий аккаунт', async () => {
    const test = appWithProbe();
    const email = newEmail();
    const cookie = await registerVerified(test, email);
    await registerVerified(test, newEmail());

    const response = await probe(test.app, cookie);

    expect(response.statusCode).toBe(200);
    const body = response.json<{ member: { accountId: string }; visible: string[] }>();
    expect(body.member).toEqual({
      userId: await userIdOf(email),
      accountId: body.member.accountId,
      role: 'owner',
    });
    expect(body.visible).toEqual([body.member.accountId]);
  });

  it('роль owner требуется, а у пользователя member: 403', async () => {
    const test = appWithProbe('owner');
    const aliceEmail = newEmail();
    const alice = await registerVerified(test, aliceEmail);
    const bob = await registerVerified(test, newEmail());
    const bobAccount = (await getMe(test.app, bob)).json<{
      currentAccount: { accountId: string };
    }>().currentAccount.accountId;
    const aliceId = await userIdOf(aliceEmail);
    await database.db
      .insert(memberships)
      .values({ accountId: bobAccount, userId: aliceId, role: 'member' });
    await database.db.insert(userAccounts).values({ userId: aliceId, accountId: bobAccount });
    await post(test.app, '/api/me/current-account', { accountId: bobAccount }, { cookie: alice });

    const response = await probe(test.app, alice);

    expect(response.statusCode).toBe(403);
  });

  it('членства нет, а текущий аккаунт в сессии остался: 403 и текущий аккаунт обнуляется', async () => {
    const test = appWithProbe();
    const email = newEmail();
    const cookie = await registerVerified(test, email);
    const userId = await userIdOf(email);
    // Такое состояние ссылки базы не допускают; суперпользователь создаёт его в обход
    // внешних ключей, чтобы проверить последнюю линию защиты.
    await database.client.transaction(async (tx) => {
      await tx.query("set local session_replication_role = 'replica'");
      await tx.query('delete from memberships where user_id = $1', [userId]);
    });

    const response = await probe(test.app, cookie);

    expect(response.statusCode).toBe(403);
    const [session] = await sessionRows(userId);
    expect(session?.currentAccountId).toBeNull();
  });

  it('почта не подтверждена: 403', async () => {
    const test = appWithProbe();
    const email = newEmail();
    const cookie = await registerVerified(test, email);
    await database.db
      .update(users)
      .set({ emailVerifiedAt: null })
      .where(eq(users.id, await userIdOf(email)));

    const response = await probe(test.app, cookie);

    expect(response.statusCode).toBe(403);
    expect((await getMe(test.app, cookie)).statusCode).toBe(403);
  });
});

describe('защита запросов', () => {
  it.each([
    ['нет Origin', null],
    ['чужой Origin', 'https://evil.example.test'],
    ['Origin null', 'null'],
    ['тот же узел, другой порт', 'https://cabinet.example.test:8443'],
  ])('%s: изменяющий запрос 403, до разбора тела', async (_name, origin) => {
    const test = newApp();

    const response = await post(
      test.app,
      '/api/auth/register',
      { email: newEmail(), password: PASSWORD, consent: true },
      { origin },
    );

    expect(response.statusCode).toBe(403);
    expect(test.mailer.sent).toHaveLength(0);
  });

  it('GET /api/me без Origin проходит проверку Origin (не изменяет данных)', async () => {
    const test = newApp();

    expect((await getMe(test.app)).statusCode).toBe(401);
  });

  it('CORS не включён: заголовков Access-Control-* нет', async () => {
    const test = newApp();

    const response = await test.app.inject({
      method: 'OPTIONS',
      url: '/api/auth/login',
      headers: { origin: 'https://evil.example.test', 'access-control-request-method': 'POST' },
    });

    expect(Object.keys(response.headers).some((name) => name.startsWith('access-control-'))).toBe(
      false,
    );
  });

  it('ответы /api: Cache-Control no-store', async () => {
    const test = newApp();

    const response = await post(test.app, '/api/auth/login', {
      email: newEmail(),
      password: PASSWORD,
    });

    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('маршруты под /api, /health без префикса', async () => {
    const test = newApp();

    const withoutPrefix = await post(test.app, '/auth/login', {
      email: newEmail(),
      password: PASSWORD,
    });
    const health = await test.app.inject({ method: 'GET', url: '/health' });

    expect(withoutPrefix.statusCode).toBe(404);
    expect(health.statusCode).toBe(200);
  });

  it('без настроек кабинета маршруты входа не подключены', async () => {
    const app = buildApp();
    opened.push(app);

    const response = await post(app, '/api/auth/login', { email: newEmail(), password: PASSWORD });

    expect(response.statusCode).toBe(404);
  });
});

describe('журнал', () => {
  it('пароль, токены ссылок, идентификатор сессии и хеш не попадают в журнал', async () => {
    const test = newApp();
    const email = newEmail();
    const secrets: string[] = [PASSWORD, 'новый-пароль-12345'];

    await register(test.app, email);
    const verifyToken = tokenFromLetter(test.mailer, email, '/verify-email');
    const verified = await post(test.app, '/api/auth/verify-email', { token: verifyToken });
    const firstSession = sessionIdOf(sessionCookieOf(verified));
    const login = await post(test.app, '/api/auth/login', { email, password: PASSWORD });
    const secondSession = sessionIdOf(sessionCookieOf(login));
    await post(test.app, '/api/auth/login', { email, password: 'неверный-пароль-1' });
    await post(test.app, '/api/auth/request-password-reset', { email });
    const resetToken = tokenFromLetter(test.mailer, email, '/reset-password');
    await post(test.app, '/api/auth/reset-password', {
      token: resetToken,
      password: 'новый-пароль-12345',
    });
    // Токен в строке адреса: журнал пишет путь без «?…».
    await post(test.app, `/api/auth/verify-email?token=${verifyToken}`, { token: verifyToken });
    secrets.push(verifyToken, resetToken, firstSession, secondSession);
    const [user] = await database.db.select().from(users).where(eq(users.email, email));

    const text = test.logs.text();
    expect(test.logs.lines.length).toBeGreaterThan(10);
    for (const secret of secrets) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toContain(hashSecretToken(verifyToken));
    expect(text).not.toContain(user?.passwordHash ?? 'нет хеша');
    expect(text).not.toContain('$argon2id');
  });
});

// TASK-030: настоящий сервис писем отвечает сотни миллисекунд и может зависнуть или упасть.
// Ответ регистрации и сброса пароля не должен ждать отправку: иначе по времени ответа было бы
// видно, есть ли такой пользователь (письмо уходит только ему) и удалась ли отправка.
describe('отправка письма не задерживает ответ (TASK-030)', () => {
  // Заглушка, у которой отправка не заканчивается никогда.
  function hangingApp() {
    const calls: string[] = [];
    const mailer = {
      send: (letter: { to: string }) => {
        calls.push(letter.to);
        return new Promise<void>(() => undefined);
      },
    };
    const logs = captureLogs();
    const app = buildApp({
      logLevel: 'info',
      logStream: logs.stream,
      cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Т', mailer },
    });
    opened.push(app);
    return { app, calls, logs };
  }

  it('регистрация новой и занятой почты: ответ приходит, хотя отправка не закончилась', async () => {
    const { app, calls } = hangingApp();
    const email = newEmail();

    const first = await post(app, '/api/auth/register', {
      email,
      password: PASSWORD,
      consent: true,
    });
    const second = await post(app, '/api/auth/register', {
      email,
      password: PASSWORD,
      consent: true,
    });

    expect(first.json()).toEqual(EMAIL_SENT);
    expect(second.json()).toEqual(EMAIL_SENT);
    expect(calls).toEqual([email, email]);
  });

  it('сброс пароля есть и нет пользователя, повтор письма: ответ приходит, не дожидаясь отправки', async () => {
    const { app, calls } = hangingApp();
    const email = newEmail();
    await post(app, '/api/auth/register', { email, password: PASSWORD, consent: true });

    const known = await post(app, '/api/auth/request-password-reset', { email });
    const unknown = await post(app, '/api/auth/request-password-reset', { email: newEmail() });
    const resend = await post(app, '/api/auth/resend-verification', { email });

    expect(known.json()).toEqual(EMAIL_SENT);
    expect(unknown.json()).toEqual(EMAIL_SENT);
    expect(resend.json()).toEqual(EMAIL_SENT);
    expect(calls).toEqual([email, email, email]);
  });

  it('сбой отправки: в журнале код ошибки, без адреса, текста ответа сервера и письма', async () => {
    const logs = captureLogs();
    const failingMailer = {
      send: async () => {
        throw Object.assign(new Error('550 broken@example.test: no such user'), {
          code: 'EENVELOPE',
          responseCode: 550,
          response: '550 5.1.1 <broken@example.test> no such user',
        });
      },
    };
    const app = buildApp({
      logLevel: 'info',
      logStream: logs.stream,
      cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Т', mailer: failingMailer },
    });
    opened.push(app);
    const email = newEmail();

    const response = await post(app, '/api/auth/register', {
      email,
      password: PASSWORD,
      consent: true,
    });

    expect(response.json()).toEqual(EMAIL_SENT);
    await vi.waitFor(() => expect(logs.text()).toContain('письмо не отправлено'));
    const text = logs.text();
    expect(text).toContain('EENVELOPE');
    expect(text).toContain('550');
    expect(text).not.toContain(email);
    expect(text).not.toContain('broken@example.test');
    expect(text).not.toContain('#token=');
  });
});

// После возврата security (С-1, docs/security/TASK-030.md): каждое письмо платное, поэтому
// у сервера общий предел отправленных писем в час и в сутки. Считаются только письма,
// которые действительно уходят. Сверх предела письмо не уходит, ответ тот же,
// в журнале одно предупреждение за окно, без адресов.
describe('общий предел отправленных писем в час и в сутки (TASK-030)', () => {
  const HOUR = 3_600_000;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function limitedApp(mailLimits: { hourly: number; daily: number }) {
    const mailer = new MemoryMailer();
    const logs = captureLogs();
    const app = buildApp({
      logLevel: 'info',
      logStream: logs.stream,
      cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Т', mailer, mailLimits },
    });
    opened.push(app);
    return { app, mailer, logs };
  }

  // Регистрация новой почты с отдельного IP: пределы по IP и почте не мешают.
  async function registerFrom(app: FastifyInstance, index: number, email = newEmail()) {
    const response = await post(
      app,
      '/api/auth/register',
      { email, password: PASSWORD, consent: true },
      {
        ip: `10.30.${index}.1`,
      },
    );
    return { response, email };
  }

  const warnings = (logs: LogCapture) =>
    logs.lines.filter((line) => line.includes('общий предел писем'));

  it('часовой предел: сверх него письмо не уходит, ответ тот же, одно предупреждение без адресов', async () => {
    const test = limitedApp({ hourly: 3, daily: 100 });
    const results = [];
    for (let index = 0; index < 5; index += 1) {
      results.push(await registerFrom(test.app, index));
    }

    for (const { response } of results) {
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(EMAIL_SENT);
    }
    expect(test.mailer.sent.map((letter) => letter.to)).toEqual(
      results.slice(0, 3).map((result) => result.email),
    );
    expect(warnings(test.logs)).toHaveLength(1);
    expect(warnings(test.logs)[0]).toMatch(/"level":40/);
    for (const { email } of results) {
      expect(test.logs.text()).not.toContain(email);
    }
  });

  it('запросы без письма (сброс на неизвестную почту) предел не тратят', async () => {
    const test = limitedApp({ hourly: 2, daily: 100 });
    for (let index = 0; index < 5; index += 1) {
      await post(
        test.app,
        '/api/auth/request-password-reset',
        { email: newEmail() },
        {
          ip: `10.31.${index}.1`,
        },
      );
    }

    await registerFrom(test.app, 50);
    await registerFrom(test.app, 51);

    expect(test.mailer.sent).toHaveLength(2);
    expect(warnings(test.logs)).toHaveLength(0);
  });

  it('суточный предел держит и после смены часового окна; через сутки письма снова уходят', async () => {
    const realNow = Date.now.bind(Date);
    let shift = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
    const test = limitedApp({ hourly: 2, daily: 3 });

    await registerFrom(test.app, 1);
    await registerFrom(test.app, 2);
    await registerFrom(test.app, 3); // сверх часового
    shift = HOUR + 60_000;
    await registerFrom(test.app, 4); // новый час: третье письмо за сутки
    const overDaily = await registerFrom(test.app, 5); // сверх суточного

    expect(overDaily.response.json()).toEqual(EMAIL_SENT);
    expect(test.mailer.sent).toHaveLength(3);
    // По одному предупреждению на каждое исчерпанное окно: часовое, затем суточное.
    expect(warnings(test.logs)).toHaveLength(2);
    expect(warnings(test.logs)[1]).toContain('daily');

    shift = 24 * HOUR + 2 * 60_000;
    await registerFrom(test.app, 6);
    expect(test.mailer.sent).toHaveLength(4);
  });

  it('сброс пароля: есть пользователь или нет, предел исчерпан или нет: ответ одинаковый', async () => {
    const test = limitedApp({ hourly: 1, daily: 100 });
    const { email } = await registerFrom(test.app, 1); // единственное письмо часа

    const known = await post(
      test.app,
      '/api/auth/request-password-reset',
      { email },
      {
        ip: '10.32.0.1',
      },
    );
    const unknown = await post(
      test.app,
      '/api/auth/request-password-reset',
      { email: newEmail() },
      {
        ip: '10.32.0.2',
      },
    );

    expect(known.statusCode).toBe(200);
    expect(known.body).toBe(unknown.body);
    expect(test.mailer.sent).toHaveLength(1);
  });

  it('без настройки mailLimits: 60 писем в час', async () => {
    const test = newApp();
    for (let index = 0; index < 61; index += 1) {
      await registerFrom(test.app, index);
    }

    expect(test.mailer.sent).toHaveLength(60);
    expect(warnings(test.logs)).toHaveLength(1);
  }, 120_000);
});
