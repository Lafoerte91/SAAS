import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { buildApp } from '../src/app.ts';
import { emailTokens, memberships, sessions, userAccounts, users } from '../src/db/index.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { RateLimiter, rateLimitKeyOfIp } from '../src/modules/auth/rate-limiter.ts';
import { hashSecretToken } from '../src/modules/auth/secret-token.ts';
import { withMember } from '../src/modules/auth/with-member.ts';
import { captureLogs, type LogCapture } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// tester: дополнительные проверки TASK-019 (вход в кабинет). Граничные случаи ссылок
// из писем, сессий, переключения аккаунта, Origin, ограничения частоты, размера тела,
// журнала и отката транзакции. База: PGlite продукта, письма: заглушка в памяти.

const ORIGIN = 'https://cabinet.example.test';
const PASSWORD = 'tester-пароль-019';
const NEW_PASSWORD = 'tester-новый-пароль-019';
const SESSION_RE = /__Host-session=([A-Za-z0-9_-]{43})/;
const EMAIL_SENT = { status: 'email_sent' };

let database: ProductTestDatabase;
let opened: FastifyInstance[] = [];
let emailCounter = 0;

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

function newEmail(): string {
  emailCounter += 1;
  return `tester019-${emailCounter}@example.test`;
}

type TestApp = { app: FastifyInstance; mailer: MemoryMailer; logs: LogCapture };

function newApp(origins: string[] = [ORIGIN]): TestApp {
  const mailer = new MemoryMailer();
  const logs = captureLogs();
  const app = buildApp({
    logLevel: 'trace',
    logStream: logs.stream,
    cabinet: { url: ORIGIN, origins, serviceName: 'Тестовый сервис', mailer },
  });
  opened.push(app);
  return { app, mailer, logs };
}

type RequestOptions = { cookie?: string; ip?: string; origin?: string | null };

function post(
  app: FastifyInstance,
  url: string,
  payload: object | string,
  options: RequestOptions = {},
): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {};
  if (options.origin !== null) {
    headers['origin'] = options.origin ?? ORIGIN;
  }
  if (options.cookie !== undefined) {
    headers['cookie'] = options.cookie;
  }
  if (typeof payload === 'string') {
    headers['content-type'] = 'application/json';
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

async function currentAccountOf(app: FastifyInstance, cookie: string): Promise<string> {
  const me = await getMe(app, cookie);
  return me.json<{ currentAccount: { accountId: string } }>().currentAccount.accountId;
}

async function expireToken(token: string) {
  await database.db
    .update(emailTokens)
    .set({ expiresAt: sql`now() - interval '1 second'` })
    .where(eq(emailTokens.tokenHash, hashSecretToken(token)));
}

async function requestReset(test: TestApp, email: string): Promise<string> {
  const response = await post(test.app, '/api/auth/request-password-reset', { email });
  expect(response.statusCode).toBe(200);
  return tokenFromLetter(test.mailer, email, '/reset-password');
}

// Добавить пользователя в чужой аккаунт участником (как будущее приглашение).
async function addMember(userId: string, accountId: string) {
  await database.db.insert(memberships).values({ accountId, userId, role: 'member' });
  await database.db.insert(userAccounts).values({ userId, accountId });
}

describe('tester: ссылки из писем', () => {
  it('просроченная ссылка сброса: 400, пароль не меняется, сессии остаются', async () => {
    const test = newApp();
    const email = newEmail();
    const cookie = await registerVerified(test, email);
    const token = await requestReset(test, email);
    await expireToken(token);

    const response = await post(test.app, '/api/auth/reset-password', {
      token,
      password: NEW_PASSWORD,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'invalid_token' });
    expect(setCookieOf(response)).toBe('');
    expect((await getMe(test.app, cookie)).statusCode).toBe(200);
    const oldPassword = await post(test.app, '/api/auth/login', { email, password: PASSWORD });
    expect(oldPassword.statusCode).toBe(200);
  });

  it('ссылка сброса истекает через час: за секунду до срока работает', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);
    const token = await requestReset(test, email);
    // Сдвигаем время выдачи на 59 мин 59 с назад: срок ещё не вышел.
    await database.db
      .update(emailTokens)
      .set({ expiresAt: sql`now() + interval '1 second'` })
      .where(eq(emailTokens.tokenHash, hashSecretToken(token)));

    const response = await post(test.app, '/api/auth/reset-password', {
      token,
      password: NEW_PASSWORD,
    });

    expect(response.statusCode).toBe(200);
  });

  it('просроченная ссылка подтверждения не подтверждает почту; повтор письма даёт рабочую', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const token = tokenFromLetter(test.mailer, email, '/verify-email');
    await expireToken(token);

    const expired = await post(test.app, '/api/auth/verify-email', { token });
    const [user] = await database.db.select().from(users).where(eq(users.email, email));
    await post(test.app, '/api/auth/resend-verification', { email });
    const fresh = tokenFromLetter(test.mailer, email, '/verify-email');
    const verified = await post(test.app, '/api/auth/verify-email', { token: fresh });

    expect(expired.statusCode).toBe(400);
    expect(setCookieOf(expired)).toBe('');
    expect(user?.emailVerifiedAt).toBeNull();
    expect(verified.statusCode).toBe(200);
  });

  it('новый запрос сброса гасит прежнюю ссылку сброса', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);
    const first = await requestReset(test, email);
    const second = await requestReset(test, email);

    const old = await post(test.app, '/api/auth/reset-password', {
      token: first,
      password: NEW_PASSWORD,
    });
    const fresh = await post(test.app, '/api/auth/reset-password', {
      token: second,
      password: NEW_PASSWORD,
    });

    expect(second).not.toBe(first);
    expect(old.statusCode).toBe(400);
    expect(fresh.statusCode).toBe(200);
  });

  it('ссылки разных видов не гасят друг друга: повтор подтверждения не трогает ссылку сброса', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const reset = await requestReset(test, email);
    await post(test.app, '/api/auth/resend-verification', { email });
    const verify = tokenFromLetter(test.mailer, email, '/verify-email');

    const verified = await post(test.app, '/api/auth/verify-email', { token: verify });
    const resetDone = await post(test.app, '/api/auth/reset-password', {
      token: reset,
      password: NEW_PASSWORD,
    });

    expect(verified.statusCode).toBe(200);
    expect(resetDone.statusCode).toBe(200);
  });

  it('использованная ссылка подтверждения не годится для сброса пароля, и наоборот', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const verify = tokenFromLetter(test.mailer, email, '/verify-email');
    await post(test.app, '/api/auth/verify-email', { token: verify });
    const reset = await requestReset(test, email);
    await post(test.app, '/api/auth/reset-password', { token: reset, password: NEW_PASSWORD });

    const verifyAsReset = await post(test.app, '/api/auth/reset-password', {
      token: verify,
      password: 'ещё-пароль-tester',
    });
    const resetAsVerify = await post(test.app, '/api/auth/verify-email', { token: reset });

    expect(verifyAsReset.statusCode).toBe(400);
    expect(resetAsVerify.statusCode).toBe(400);
  });

  it('ссылка сброса, применённая для подтверждения, остаётся годной для сброса', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);
    const reset = await requestReset(test, email);

    const wrongRoute = await post(test.app, '/api/auth/verify-email', { token: reset });
    const rightRoute = await post(test.app, '/api/auth/reset-password', {
      token: reset,
      password: NEW_PASSWORD,
    });

    expect(wrongRoute.statusCode).toBe(400);
    expect(rightRoute.statusCode).toBe(200);
  });

  it('два одновременных подтверждения одной ссылкой: проходит ровно одно', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const token = tokenFromLetter(test.mailer, email, '/verify-email');

    const results = await Promise.all([
      post(test.app, '/api/auth/verify-email', { token }),
      post(test.app, '/api/auth/verify-email', { token }),
    ]);

    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect(await sessionRows(await userIdOf(email))).toHaveLength(1);
  });

  it.each([
    ['короче 43 символов', 'A'.repeat(42)],
    ['длиннее 43 символов', 'A'.repeat(44)],
    ['недопустимые символы', `${'A'.repeat(42)}=`],
    ['пустая строка', ''],
  ])('токен не того вида (%s): 400, в базу не идём', async (_name, token) => {
    const test = newApp();
    const start = database.queries.length;

    const verify = await post(test.app, '/api/auth/verify-email', { token });
    const reset = await post(test.app, '/api/auth/reset-password', {
      token,
      password: NEW_PASSWORD,
    });

    expect(verify.statusCode).toBe(400);
    expect(reset.statusCode).toBe(400);
    expect(database.queries.slice(start)).toHaveLength(0);
  });
});

describe('tester: вход и сброс пароля', () => {
  it('вход до подтверждения почты: в базе не появляется сессия', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);

    const response = await post(test.app, '/api/auth/login', { email, password: PASSWORD });

    expect(response.statusCode).toBe(403);
    expect(setCookieOf(response)).toBe('');
    expect(await sessionRows(await userIdOf(email))).toHaveLength(0);
  });

  it('сброс пароля без подтверждённой почты: почта подтверждается, кабинет открывается', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const reset = await requestReset(test, email);

    const response = await post(test.app, '/api/auth/reset-password', {
      token: reset,
      password: NEW_PASSWORD,
    });

    expect(response.statusCode).toBe(200);
    expect((await getMe(test.app, sessionCookieOf(response))).statusCode).toBe(200);
  });

  it('сброс пароля: старая cookie, присланная с запросом сброса, тоже перестаёт работать', async () => {
    const test = newApp();
    const email = newEmail();
    const old = await registerVerified(test, email);
    const reset = await requestReset(test, email);

    const response = await post(
      test.app,
      '/api/auth/reset-password',
      { token: reset, password: NEW_PASSWORD },
      { cookie: old },
    );

    const fresh = sessionCookieOf(response);
    expect(fresh).not.toBe(old);
    expect((await getMe(test.app, old)).statusCode).toBe(401);
    expect((await getMe(test.app, fresh)).statusCode).toBe(200);
    expect(await sessionRows(await userIdOf(email))).toHaveLength(1);
  });

  it('сброс пароля одного пользователя не трогает сессии другого', async () => {
    const test = newApp();
    const alice = newEmail();
    await registerVerified(test, alice);
    const bob = await registerVerified(test, newEmail());
    const reset = await requestReset(test, alice);

    await post(test.app, '/api/auth/reset-password', { token: reset, password: NEW_PASSWORD });

    expect((await getMe(test.app, bob)).statusCode).toBe(200);
  });

  it('пароль ровно 10 символов принимается, 256 символов принимается', async () => {
    const test = newApp();

    const ten = await post(test.app, '/api/auth/register', {
      email: newEmail(),
      password: '1234567890',
      consent: true,
    });
    const max = await post(test.app, '/api/auth/register', {
      email: newEmail(),
      password: 'a'.repeat(256),
      consent: true,
    });

    expect(ten.statusCode).toBe(200);
    expect(max.statusCode).toBe(200);
  });

  it('вход с паролем длиннее 256 символов: 400 до проверки хеша', async () => {
    const test = newApp();

    const response = await post(test.app, '/api/auth/login', {
      email: newEmail(),
      password: 'a'.repeat(257),
    });

    expect(response.statusCode).toBe(400);
  });

  it.each([
    ['пустой объект', '{}'],
    ['массив', '[]'],
    ['строка', '"text"'],
    ['null', 'null'],
    ['неверный JSON', '{"email":'],
    ['поля не той природы', '{"email":123,"password":["x"]}'],
  ])('тело входа: %s — 400, не 500', async (_name, body) => {
    const test = newApp();

    const response = await post(test.app, '/api/auth/login', body);

    expect(response.statusCode).toBe(400);
  });

  it('выход с подделанной cookie: 200, cookie обнуляется, чужие сессии целы', async () => {
    const test = newApp();
    const other = await registerVerified(test, newEmail());

    const response = await post(
      test.app,
      '/api/auth/logout',
      {},
      { cookie: `__Host-session=${'B'.repeat(43)}` },
    );

    expect(response.statusCode).toBe(200);
    expect(setCookieOf(response)).toContain('Max-Age=0');
    expect((await getMe(test.app, other)).statusCode).toBe(200);
  });
});

describe('tester: cookie сессии', () => {
  it.each([
    ['без префикса __Host-', (id: string) => `session=${id}`],
    ['префикс в другом регистре', (id: string) => `__host-session=${id}`],
    ['префикс __Secure-', (id: string) => `__Secure-session=${id}`],
    ['значение обрезано', (id: string) => `__Host-session=${id.slice(1)}`],
    ['значение с лишним символом', (id: string) => `__Host-session=${id}x`],
    ['значение изменено в одном символе', (id: string) => `__Host-session=${flip(id)}`],
    ['пустое значение', () => '__Host-session='],
  ])('%s: 401', async (_name, build) => {
    const test = newApp();
    const cookie = await registerVerified(test, newEmail());
    const id = sessionIdOf(cookie);

    const response = await getMe(test.app, build(id));

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'unauthorized' });
  });

  it('cookie сессии среди других cookie читается', async () => {
    const test = newApp();
    const cookie = await registerVerified(test, newEmail());

    const response = await getMe(test.app, `theme=dark; ${cookie}; lang=ru`);

    expect(response.statusCode).toBe(200);
  });

  it('удалённый пользователь: его cookie даёт 401', async () => {
    const test = newApp();
    const email = newEmail();
    const cookie = await registerVerified(test, email);
    await database.db.delete(users).where(eq(users.email, email));

    expect((await getMe(test.app, cookie)).statusCode).toBe(401);
  });

  it('в базе только хеш: сырой идентификатор из cookie не найден ни в одной строке sessions', async () => {
    const test = newApp();
    const email = newEmail();
    const cookie = await registerVerified(test, email);
    const id = sessionIdOf(cookie);

    const rows = await sessionRows(await userIdOf(email));

    expect(JSON.stringify(rows)).not.toContain(id);
  });
});

function flip(id: string): string {
  const last = id.at(-1) === 'A' ? 'B' : 'A';
  return `${id.slice(0, -1)}${last}`;
}

describe('tester: переключение аккаунта', () => {
  it('переключение сохраняется в сессии: следующий /api/me показывает новый аккаунт', async () => {
    const test = newApp();
    const aliceEmail = newEmail();
    const alice = await registerVerified(test, aliceEmail);
    const bob = await registerVerified(test, newEmail());
    const bobAccount = await currentAccountOf(test.app, bob);
    await addMember(await userIdOf(aliceEmail), bobAccount);

    const switched = await post(
      test.app,
      '/api/me/current-account',
      { accountId: bobAccount },
      { cookie: alice },
    );

    expect(switched.statusCode).toBe(200);
    expect(await currentAccountOf(test.app, alice)).toBe(bobAccount);
  });

  it('отказ в переключении не меняет текущий аккаунт сессии', async () => {
    const test = newApp();
    const alice = await registerVerified(test, newEmail());
    const bob = await registerVerified(test, newEmail());
    const aliceAccount = await currentAccountOf(test.app, alice);
    const bobAccount = await currentAccountOf(test.app, bob);

    const response = await post(
      test.app,
      '/api/me/current-account',
      { accountId: bobAccount },
      { cookie: alice },
    );

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'forbidden' });
    expect(await currentAccountOf(test.app, alice)).toBe(aliceAccount);
  });

  it('пользователя удалили из аккаунта: переключение 403, аккаунт пропал из /api/me, текущий обнулён', async () => {
    const test = newApp();
    const aliceEmail = newEmail();
    const alice = await registerVerified(test, aliceEmail);
    const bob = await registerVerified(test, newEmail());
    const bobAccount = await currentAccountOf(test.app, bob);
    const aliceId = await userIdOf(aliceEmail);
    await addMember(aliceId, bobAccount);
    await post(test.app, '/api/me/current-account', { accountId: bobAccount }, { cookie: alice });
    // Удаление участника, как его сделает будущий маршрут: строка членства, указатель каскадом.
    await database.db
      .delete(memberships)
      .where(sql`${memberships.userId} = ${aliceId} and ${memberships.accountId} = ${bobAccount}`);

    const again = await post(
      test.app,
      '/api/me/current-account',
      { accountId: bobAccount },
      { cookie: alice },
    );
    const me = await getMe(test.app, alice);

    expect(again.statusCode).toBe(403);
    expect(again.json()).toEqual({ error: 'forbidden' });
    expect(me.statusCode).toBe(200);
    expect(me.body).not.toContain(bobAccount);
    expect(me.json<{ currentAccount: unknown }>().currentAccount).toBeNull();
    const [session] = await database.db
      .select()
      .from(sessions)
      .where(eq(sessions.idHash, hashSecretToken(sessionIdOf(alice))));
    expect(session?.currentAccountId).toBeNull();
  });

  it('номер аккаунта в теле игнорируется withMember: работа видит только аккаунт сессии', async () => {
    const test = newApp();
    test.app.post('/api/probe', (request) =>
      withMember(request, async (_tx, member) => ({ accountId: member.accountId })),
    );
    const alice = await registerVerified(test, newEmail());
    const bob = await registerVerified(test, newEmail());
    const aliceAccount = await currentAccountOf(test.app, alice);
    const bobAccount = await currentAccountOf(test.app, bob);

    const response = await post(
      test.app,
      `/api/probe?accountId=${bobAccount}`,
      { accountId: bobAccount, account_id: bobAccount },
      { cookie: alice },
    );

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ accountId: aliceAccount });
  });

  it('withMember после удаления из текущего аккаунта: 403', async () => {
    const test = newApp();
    test.app.get('/api/probe', (request) => withMember(request, async () => ({ ok: true })));
    const aliceEmail = newEmail();
    const alice = await registerVerified(test, aliceEmail);
    const bob = await registerVerified(test, newEmail());
    const bobAccount = await currentAccountOf(test.app, bob);
    const aliceId = await userIdOf(aliceEmail);
    await addMember(aliceId, bobAccount);
    await post(test.app, '/api/me/current-account', { accountId: bobAccount }, { cookie: alice });
    await database.db
      .delete(memberships)
      .where(sql`${memberships.userId} = ${aliceId} and ${memberships.accountId} = ${bobAccount}`);

    const response = await test.app.inject({
      method: 'GET',
      url: '/api/probe',
      headers: { cookie: alice },
    });

    expect(response.statusCode).toBe(403);
    expect(response.body).not.toContain(bobAccount);
  });
});

describe('tester: проверка Origin', () => {
  it.each([
    ['другая схема', 'http://cabinet.example.test'],
    ['косая черта на конце', 'https://cabinet.example.test/'],
    ['путь после адреса', 'https://cabinet.example.test/login'],
    ['верхний регистр', 'HTTPS://CABINET.EXAMPLE.TEST'],
    ['поддомен', 'https://evil.cabinet.example.test'],
    ['хвост в имени узла', 'https://cabinet.example.test.evil.test'],
    ['явный порт 443', 'https://cabinet.example.test:443'],
    ['пробел на конце', 'https://cabinet.example.test '],
    ['пустая строка', ''],
  ])('похожий адрес (%s): 403 forbidden_origin', async (_name, origin) => {
    const test = newApp();

    const response = await post(
      test.app,
      '/api/auth/login',
      { email: newEmail(), password: PASSWORD },
      { origin },
    );

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'forbidden_origin' });
  });

  it.each([
    '/api/auth/register',
    '/api/auth/verify-email',
    '/api/auth/resend-verification',
    '/api/auth/login',
    '/api/auth/logout',
    '/api/auth/request-password-reset',
    '/api/auth/reset-password',
    '/api/me/current-account',
  ])('%s без Origin: 403 forbidden_origin', async (url) => {
    const test = newApp();

    const response = await post(test.app, url, {}, { origin: null });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'forbidden_origin' });
  });

  it('выход с чужого сайта: 403, сессия остаётся', async () => {
    const test = newApp();
    const cookie = await registerVerified(test, newEmail());

    const response = await post(
      test.app,
      '/api/auth/logout',
      {},
      { cookie, origin: 'https://evil.example.test' },
    );

    expect(response.statusCode).toBe(403);
    expect((await getMe(test.app, cookie)).statusCode).toBe(200);
  });

  it('несколько разрешённых адресов: принимается каждый из списка', async () => {
    const second = 'https://app.example.test';
    const test = newApp([ORIGIN, second]);

    const first = await post(test.app, '/api/auth/login', { email: newEmail(), password: 'x' });
    const other = await post(
      test.app,
      '/api/auth/login',
      { email: newEmail(), password: 'x' },
      { origin: second },
    );

    expect(first.statusCode).toBe(401);
    expect(other.statusCode).toBe(401);
  });

  it('ответы 403 по Origin тоже с Cache-Control: no-store', async () => {
    const test = newApp();

    const response = await post(test.app, '/api/auth/login', {}, { origin: null });

    expect(response.headers['cache-control']).toBe('no-store');
  });
});

describe('tester: ограничение частоты', () => {
  it('вход: 5 неудач на одну почту в разном регистре и с пробелами считаются вместе', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);
    const variants = [
      email,
      email.toUpperCase(),
      ` ${email}`,
      `${email} `,
      ` ${email.toUpperCase()} `,
    ];
    for (const [index, variant] of variants.entries()) {
      const response = await post(
        test.app,
        '/api/auth/login',
        { email: variant, password: 'неверный-1' },
        { ip: `10.1.0.${index + 1}` },
      );
      expect(response.statusCode).toBe(401);
    }

    const blocked = await post(
      test.app,
      '/api/auth/login',
      { email, password: PASSWORD },
      { ip: '10.1.0.99' },
    );

    expect(blocked.statusCode).toBe(429);
  });

  it('письма: 5 запросов на одну почту в разном регистре и с пробелами считаются вместе', async () => {
    const test = newApp();
    const email = newEmail();
    const variants = [
      email,
      email.toUpperCase(),
      ` ${email}`,
      `${email} `,
      ` ${email.toUpperCase()} `,
    ];
    const codes: number[] = [];
    for (const [index, variant] of variants.entries()) {
      const response = await post(
        test.app,
        '/api/auth/request-password-reset',
        { email: variant },
        { ip: `10.2.0.${index + 1}` },
      );
      codes.push(response.statusCode);
    }

    const sixth = await post(
      test.app,
      '/api/auth/resend-verification',
      { email },
      { ip: '10.2.0.99' },
    );

    expect(codes).toEqual([200, 200, 200, 200, 200]);
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json()).toEqual({ error: 'too_many_requests' });
  });

  it('регистрация с одной почтой: шестая попытка 429, письма после предела не уходят', async () => {
    const test = newApp();
    const email = newEmail();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await post(
        test.app,
        '/api/auth/register',
        {
          email: attempt % 2 === 0 ? email : email.toUpperCase(),
          password: PASSWORD,
          consent: true,
        },
        { ip: `10.3.0.${attempt + 1}` },
      );
    }
    const before = test.mailer.sent.length;

    const sixth = await post(
      test.app,
      '/api/auth/register',
      { email, password: PASSWORD, consent: true },
      { ip: '10.3.0.99' },
    );

    expect(sixth.statusCode).toBe(429);
    expect(test.mailer.sent).toHaveLength(before);
  });

  it('удачный вход не расходует предел неудач', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);
    const codes: number[] = [];
    for (let attempt = 0; attempt < 7; attempt += 1) {
      const response = await post(test.app, '/api/auth/login', { email, password: PASSWORD });
      codes.push(response.statusCode);
    }

    expect(codes.every((code) => code === 200)).toBe(true);
  });

  it('предел входа своего приложения: у нового экземпляра счётчики свои', async () => {
    const first = newApp();
    const email = newEmail();
    await registerVerified(first, email);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await post(first.app, '/api/auth/login', { email, password: 'неверный-1' });
    }
    const second = newApp();

    const blocked = await post(first.app, '/api/auth/login', { email, password: PASSWORD });
    const fresh = await post(second.app, '/api/auth/login', { email, password: PASSWORD });

    expect(blocked.statusCode).toBe(429);
    expect(fresh.statusCode).toBe(200);
  });
});

// tester, круг 2: ограничение частоты после исправления Н-1, Н-2, Л-1 (docs/security/TASK-019.md).
function manualClock() {
  let time = 1_000_000;
  return {
    now: () => time,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe('tester: счётчик частоты, круг 2', () => {
  it('maxKeys 2: ключ с истёкшим окном, записанный снова, не вытесняется следующим ключом', () => {
    const time = manualClock();
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000, maxKeys: 2 }, time.now);
    limiter.record('a');
    time.advance(10);
    limiter.record('b');
    time.advance(990); // окно a истекло, окно b ещё идёт
    limiter.record('a'); // новое окно a

    time.advance(1);
    limiter.record('c');

    expect(limiter.size()).toBe(2);
    expect(limiter.isLimited('a')).toBe(true);
    expect(limiter.isLimited('b')).toBe(false);
    expect(limiter.isLimited('c')).toBe(true);
  });

  it('maxKeys 2: новое окно a длится полный срок от повторной записи', () => {
    const time = manualClock();
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000, maxKeys: 2 }, time.now);
    limiter.record('a');
    time.advance(1000);
    limiter.record('a');

    time.advance(999);
    expect(limiter.isLimited('a')).toBe(true);
    time.advance(1);
    expect(limiter.isLimited('a')).toBe(false);
  });

  it('forgive не уводит счётчик в минус: лишние прощения не дают лишних попыток', () => {
    const limiter = new RateLimiter({ limit: 2, windowMs: 1000 });
    const windowStart = limiter.record('k');
    for (let index = 0; index < 5; index += 1) {
      limiter.forgive('k', windowStart);
    }

    expect(limiter.take('k')).toBe(true);
    expect(limiter.take('k')).toBe(true);
    expect(limiter.take('k')).toBe(false);
  });

  it('forgive по истёкшему окну ничего не делает, новое окно считается с нуля', () => {
    const time = manualClock();
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000 }, time.now);
    const windowStart = limiter.record('k');
    time.advance(1000);

    limiter.forgive('k', windowStart);

    expect(limiter.take('k')).toBe(true);
    expect(limiter.take('k')).toBe(false);
  });

  it.each([
    '',
    'abc',
    ':::',
    '::ffff:',
    '::ffff:999.1.1.1',
    '1.2.3',
    '1.2.3.4.5',
    '1.2.3.4%eth0',
    '2001:db8::zz',
    'gggg::1',
    '2001:db8:1:2:3:4:5:6:7',
    '%',
    '%eth0',
    'x'.repeat(1000),
  ])('мусор вместо IP %j: без исключения, ключ — сама строка', (ip) => {
    expect(rateLimitKeyOfIp(ip)).toBe(ip);
  });

  it('разный мусор и разные подсети /64 дают разные ключи', () => {
    const inputs = [
      '',
      'abc',
      ':::',
      '::ffff:999.1.1.1',
      '2001:db8::zz',
      'gggg::1',
      '1.2.3.4',
      '1.2.3.5',
      '2001:db8:1:2::1',
      '2001:db8:1:3::1',
      '2001:db8:2:2::1',
      '2001:db9:1:2::1',
      'fe80::1',
    ];
    const keys = new Set(inputs.map(rateLimitKeyOfIp));

    expect(keys.size).toBe(inputs.length);
  });
});

describe('tester: ограничение частоты, круг 2', () => {
  it('пачка одновременных писем на одну почту с разных IP: принято не больше 5, писем не больше 5', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const sentBefore = test.mailer.sent.length;
    const requests = [
      { url: '/api/auth/register', payload: { email, password: PASSWORD, consent: true } },
      { url: '/api/auth/resend-verification', payload: { email: email.toUpperCase() } },
      { url: '/api/auth/request-password-reset', payload: { email: ` ${email} ` } },
    ];

    const responses = await Promise.all(
      Array.from({ length: 24 }, (_, index) => {
        const { url, payload } = requests[index % 3] ?? requests[0]!;
        return post(test.app, url, payload, { ip: `10.20.0.${index + 1}` });
      }),
    );
    const codes = responses.map((response) => response.statusCode);

    // Первая регистрация уже заняла одно место из 5.
    expect(codes.filter((code) => code === 200).length).toBeLessThanOrEqual(4);
    expect(codes.every((code) => code === 200 || code === 429)).toBe(true);
    expect(test.mailer.sent.length - sentBefore).toBeLessThanOrEqual(4);
  });

  it('пачка одновременных писем с одного IP на разные почты: принято не больше 20', async () => {
    const test = newApp();
    const urls = [
      '/api/auth/register',
      '/api/auth/resend-verification',
      '/api/auth/request-password-reset',
    ];

    const responses = await Promise.all(
      Array.from({ length: 36 }, (_, index) => {
        const url = urls[index % 3] ?? '';
        const email = newEmail();
        const payload =
          url === '/api/auth/register' ? { email, password: PASSWORD, consent: true } : { email };
        return post(test.app, url, payload, { ip: '10.21.0.1' });
      }),
    );
    const codes = responses.map((response) => response.statusCode);

    expect(codes.filter((code) => code === 200).length).toBe(20);
    expect(codes.filter((code) => code === 429).length).toBe(16);
    expect(test.mailer.sent.length).toBeLessThanOrEqual(20);
  });

  it('пачка одновременных писем с одной подсети IPv6 /64 на разные почты: принято не больше 20', async () => {
    const test = newApp();

    const responses = await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        post(
          test.app,
          '/api/auth/request-password-reset',
          { email: newEmail() },
          { ip: `2001:db8:21:1::${(index + 1).toString(16)}` },
        ),
      ),
    );
    const codes = responses.map((response) => response.statusCode);

    expect(codes.filter((code) => code === 200).length).toBe(20);
  });

  it('неподтверждённая почта с верным паролем не расходует предел по почте', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);

    const correct: number[] = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const response = await post(
        test.app,
        '/api/auth/login',
        { email, password: PASSWORD },
        { ip: `10.22.0.${attempt + 1}` },
      );
      correct.push(response.statusCode);
    }
    const wrong: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await post(
        test.app,
        '/api/auth/login',
        { email, password: 'неверный-пароль' },
        { ip: `10.22.1.${attempt + 1}` },
      );
      wrong.push(response.statusCode);
    }

    expect(correct).toEqual(Array.from({ length: 8 }, () => 403));
    // Предел почты цел: все 5 неудач доступны, шестая 429.
    expect(wrong).toEqual([401, 401, 401, 401, 401, 429]);
  });

  it('неподтверждённая почта с верным паролем не расходует предел по IP', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);

    const codes: number[] = [];
    for (let attempt = 0; attempt < 22; attempt += 1) {
      const response = await post(
        test.app,
        '/api/auth/login',
        { email, password: PASSWORD },
        { ip: '10.23.0.1' },
      );
      codes.push(response.statusCode);
    }

    expect(codes).toEqual(Array.from({ length: 22 }, () => 403));
  });
});

describe('tester: размер тела', () => {
  const routes = [
    '/api/auth/register',
    '/api/auth/verify-email',
    '/api/auth/resend-verification',
    '/api/auth/login',
    '/api/auth/logout',
    '/api/auth/request-password-reset',
    '/api/auth/reset-password',
    '/api/me/current-account',
  ];

  it.each(routes)('%s: тело больше 4 КБ — 413', async (url) => {
    const test = newApp();
    const body = JSON.stringify({ email: newEmail(), pad: 'x'.repeat(4100) });

    const response = await post(test.app, url, body);

    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({ error: 'bad_request' });
  });

  it('тело ровно 4096 байт принимается к разбору (не 413)', async () => {
    const test = newApp();
    const base = JSON.stringify({ email: newEmail(), password: PASSWORD, pad: '' });
    const body = JSON.stringify({
      email: JSON.parse(base).email as string,
      password: PASSWORD,
      pad: 'x'.repeat(4096 - Buffer.byteLength(base)),
    });
    expect(Buffer.byteLength(body)).toBe(4096);

    const response = await post(test.app, '/api/auth/login', body);

    expect(response.statusCode).toBe(401);
  });

  it('4097 байт: 413', async () => {
    const test = newApp();
    const base = JSON.stringify({ email: newEmail(), password: PASSWORD, pad: '' });
    const body = JSON.stringify({
      email: JSON.parse(base).email as string,
      password: PASSWORD,
      pad: 'x'.repeat(4097 - Buffer.byteLength(base)),
    });
    expect(Buffer.byteLength(body)).toBe(4097);

    const response = await post(test.app, '/api/auth/login', body);

    expect(response.statusCode).toBe(413);
  });
});

describe('tester: журнал', () => {
  it('ошибки проверки, 413, отказы и выход: пароль, токены и cookie не попадают в журнал', async () => {
    const test = newApp();
    const email = newEmail();
    const cookie = await registerVerified(test, email);
    const sessionId = sessionIdOf(cookie);
    const shortPassword = 'Кор0тк1й!';
    const longPassword = `ДлинныйСекрет-${'q'.repeat(300)}`;
    const badToken = `СекретныйТокен${'z'.repeat(30)}`;
    const forgedSession = 'F'.repeat(43);

    await post(test.app, '/api/auth/register', { email: newEmail(), password: shortPassword });
    await post(test.app, '/api/auth/register', { email: 'not-mail', password: longPassword });
    await post(test.app, '/api/auth/login', { email, password: longPassword });
    await post(test.app, '/api/auth/verify-email', { token: badToken });
    await post(test.app, '/api/auth/reset-password', { token: badToken, password: shortPassword });
    await post(
      test.app,
      '/api/auth/login',
      JSON.stringify({ email, password: `${'s'.repeat(5000)}Секрет413` }),
    );
    await post(test.app, '/api/auth/login', { email, password: PASSWORD }, { origin: null });
    await getMe(test.app, cookie);
    await getMe(test.app, `__Host-session=${forgedSession}`);
    await post(
      test.app,
      '/api/me/current-account',
      { accountId: '99999999-9999-4999-8999-999999999999' },
      { cookie },
    );
    await post(test.app, '/api/me/current-account', { accountId: 'не-номер' }, { cookie });
    await post(test.app, '/api/auth/logout', {}, { cookie });

    const text = test.logs.text();
    expect(test.logs.lines.length).toBeGreaterThan(10);
    for (const secret of [
      PASSWORD,
      shortPassword,
      longPassword.slice(0, 20),
      badToken,
      'Секрет413',
      sessionId,
      hashSecretToken(sessionId),
      forgedSession,
      '__Host-session=',
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it('сбой базы во время регистрации: в журнале нет пароля и почты', async () => {
    const test = newApp();
    const email = newEmail();
    await installFailingTrigger();
    try {
      const response = await post(test.app, '/api/auth/register', {
        email,
        password: PASSWORD,
        consent: true,
      });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ error: 'internal_error' });
    } finally {
      await removeFailingTrigger();
    }

    const text = test.logs.text();
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain('$argon2id');
  });
});

// Ссылка из письма не записывается: триггер суперпользователя ломает вставку в email_tokens,
// транзакция регистрации или запроса письма откатывается.
async function installFailingTrigger() {
  await database.client.exec(`
    create or replace function tester_019_fail() returns trigger language plpgsql as $$
    begin
      raise exception 'tester: сбой вставки ссылки';
    end $$;
    create trigger tester_019_fail before insert on email_tokens
      for each row execute function tester_019_fail();
  `);
}

async function removeFailingTrigger() {
  await database.client.exec(`
    drop trigger if exists tester_019_fail on email_tokens;
    drop function if exists tester_019_fail();
  `);
}

describe('tester: письма и откат транзакции', () => {
  it('регистрация откатилась: письма нет, пользователя нет', async () => {
    const test = newApp();
    const email = newEmail();
    await installFailingTrigger();
    let response: LightMyRequestResponse;
    try {
      response = await post(test.app, '/api/auth/register', {
        email,
        password: PASSWORD,
        consent: true,
      });
    } finally {
      await removeFailingTrigger();
    }

    expect(response.statusCode).toBe(500);
    expect(test.mailer.sent).toHaveLength(0);
    const rows = await database.db.select().from(users).where(eq(users.email, email));
    expect(rows).toHaveLength(0);
  });

  it('запрос сброса откатился: письма нет, прежняя ссылка сброса цела', async () => {
    const test = newApp();
    const email = newEmail();
    await registerVerified(test, email);
    const previous = await requestReset(test, email);
    const before = test.mailer.sent.length;
    await installFailingTrigger();
    let response: LightMyRequestResponse;
    try {
      response = await post(test.app, '/api/auth/request-password-reset', { email });
    } finally {
      await removeFailingTrigger();
    }

    expect(response.statusCode).toBe(500);
    expect(test.mailer.sent).toHaveLength(before);
    // Удаление прежней ссылки откатилось вместе со вставкой новой.
    const reset = await post(test.app, '/api/auth/reset-password', {
      token: previous,
      password: NEW_PASSWORD,
    });
    expect(reset.statusCode).toBe(200);
  });

  it('повтор письма подтверждения откатился: письма нет', async () => {
    const test = newApp();
    const email = newEmail();
    await register(test.app, email);
    const before = test.mailer.sent.length;
    await installFailingTrigger();
    let response: LightMyRequestResponse;
    try {
      response = await post(test.app, '/api/auth/resend-verification', { email });
    } finally {
      await removeFailingTrigger();
    }

    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('tester');
    expect(test.mailer.sent).toHaveLength(before);
  });

  it('письмо подтверждения уходит один раз, на нормализованный адрес', async () => {
    const test = newApp();
    const email = newEmail();

    await post(test.app, '/api/auth/register', {
      email: `  ${email.toUpperCase()}  `,
      password: PASSWORD,
      consent: true,
    });

    expect(test.mailer.sent).toHaveLength(1);
    expect(test.mailer.sent[0]?.to).toBe(email);
  });

  it('ответ регистрации одинаков для новой и занятой почты (код, тело, без cookie)', async () => {
    const test = newApp();
    const email = newEmail();
    const fresh = await post(test.app, '/api/auth/register', {
      email,
      password: PASSWORD,
      consent: true,
    });
    const taken = await post(test.app, '/api/auth/register', {
      email,
      password: PASSWORD,
      consent: true,
    });

    expect(fresh.statusCode).toBe(taken.statusCode);
    expect(fresh.body).toBe(taken.body);
    expect(fresh.json()).toEqual(EMAIL_SENT);
    expect(setCookieOf(fresh)).toBe('');
    expect(setCookieOf(taken)).toBe('');
  });
});
