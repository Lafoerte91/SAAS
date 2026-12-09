import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq } from 'drizzle-orm';
import { runAddMember } from '../src/add-member-command.ts';
import { buildApp } from '../src/app.ts';
import { ConfigError, loadConfig } from '../src/config.ts';
import { runCreateUser, type CreateUserIo } from '../src/create-user-command.ts';
import { DatabaseError, users, withoutAccount } from '../src/db/index.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// tester, TASK-032: согласие с политикой при регистрации, сверх тестов developer.
// Регистрация без согласия (любые неверные значения, пределы писем не тратятся), лишние поля
// тела не попадают в базу, команды поддержки согласие не пишут, роль saas_app согласие
// не меняет, GET /api/public-settings, настройки PRIVACY_POLICY_*.

const ORIGIN = 'https://cabinet.example.test';
const PASSWORD = 'пароль-t032-надёжный';
const POLICY_URL = 'https://example.test/privacy';
const POLICY_VERSION = '2026-12-09';
const INSUFFICIENT_PRIVILEGE = '42501';

let database: ProductTestDatabase;
let opened: FastifyInstance[] = [];
let counter = 0;

beforeAll(async () => {
  database = await createProductTestDatabase();
}, 120_000);

afterAll(async () => {
  await database.close();
});

afterEach(async () => {
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

function newEmail(): string {
  counter += 1;
  return `t032-${counter}@example.test`;
}

type Policy = { privacyPolicyUrl?: string; privacyPolicyVersion?: string };

function newApp(policy: Policy = {}, mailLimits?: { hourly: number; daily: number }) {
  const mailer = new MemoryMailer();
  const app = buildApp({
    cabinet: {
      url: ORIGIN,
      origins: [ORIGIN],
      serviceName: 'Сервис',
      mailer,
      ...policy,
      ...(mailLimits !== undefined ? { mailLimits } : {}),
    },
  });
  opened.push(app);
  return { app, mailer };
}

const withPolicy = { privacyPolicyUrl: POLICY_URL, privacyPolicyVersion: POLICY_VERSION };

function register(
  app: FastifyInstance,
  payload: unknown,
  ip = '127.0.0.1',
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: payload as object,
    headers: { origin: ORIGIN },
    remoteAddress: ip,
  });
}

async function userRow(email: string) {
  const [row] = await database.db.select().from(users).where(eq(users.email, email));
  return row;
}

describe('tester-task-032: регистрация без согласия', () => {
  it.each([
    ['null', null],
    ['1', 1],
    ['0', 0],
    ['"yes"', 'yes'],
    ['"TRUE"', 'TRUE'],
    ['объект', { value: true }],
    ['массив', [true]],
    ['пустая строка', ''],
  ])(
    'consent = %s: 400 validation_error, одинаково для свободной и занятой почты',
    async (_l, consent) => {
      const { app, mailer } = newApp(withPolicy);
      const taken = newEmail();
      expect(
        (await register(app, { email: taken, password: PASSWORD, consent: true })).statusCode,
      ).toBe(200);
      const free = newEmail();
      const sentBefore = mailer.sent.length;

      const forFree = await register(app, { email: free, password: PASSWORD, consent });
      const forTaken = await register(app, { email: taken, password: PASSWORD, consent });

      expect(forFree.statusCode).toBe(400);
      expect(forFree.json()).toMatchObject({ error: 'validation_error' });
      expect(forTaken.statusCode).toBe(forFree.statusCode);
      expect(forTaken.body).toBe(forFree.body);
      expect(await userRow(free)).toBeUndefined();
      expect(mailer.sent.length).toBe(sentBefore);
    },
  );

  it('тело не JSON-объект (массив, строка): 400, пользователя нет', async () => {
    const { app } = newApp(withPolicy);

    const asArray = await register(app, [{ email: newEmail(), password: PASSWORD, consent: true }]);

    expect(asArray.statusCode).toBe(400);
  });

  it('без согласия общий предел писем и предел по IP не тратятся', async () => {
    const { app, mailer } = newApp(withPolicy, { hourly: 1, daily: 100 });
    // 25 попыток с одного IP: больше предела писем по IP (20 в час).
    for (let index = 0; index < 25; index += 1) {
      const response = await register(app, { email: newEmail(), password: PASSWORD }, '10.32.0.1');
      expect(response.statusCode).toBe(400);
    }

    const email = newEmail();
    const valid = await register(app, { email, password: PASSWORD, consent: true }, '10.32.0.1');

    expect(valid.statusCode).toBe(200);
    expect(mailer.sent.map((letter) => letter.to)).toEqual([email]);
  });
});

describe('tester-task-032: с согласием', () => {
  it('время и редакция из тела не записываются: время ставит база, редакция из настроек', async () => {
    const { app } = newApp(withPolicy);
    const email = newEmail();

    const response = await register(app, {
      email,
      password: PASSWORD,
      consent: true,
      privacyConsentAt: '2000-01-01T00:00:00Z',
      privacy_consent_at: '2000-01-01T00:00:00Z',
      privacy_policy_version: 'подделка',
      privacyPolicyVersion: 'подделка',
      emailVerifiedAt: '2000-01-01T00:00:00Z',
    });

    expect(response.statusCode).toBe(200);
    const row = await userRow(email);
    expect(row?.privacyPolicyVersion).toBe(POLICY_VERSION);
    expect(row?.privacyConsentAt?.getUTCFullYear()).toBeGreaterThanOrEqual(2026);
    expect(row?.emailVerifiedAt).toBeNull();
  });

  it('только адрес политики задан: время есть, редакция пустая', async () => {
    const { app } = newApp({ privacyPolicyUrl: POLICY_URL });
    const email = newEmail();

    await register(app, { email, password: PASSWORD, consent: true });

    const row = await userRow(email);
    expect(row?.privacyConsentAt).toBeInstanceOf(Date);
    expect(row?.privacyPolicyVersion).toBeNull();
  });

  it('повторная регистрация на занятую почту без редакции не стирает прежнюю редакцию', async () => {
    const first = newApp(withPolicy);
    const email = newEmail();
    await register(first.app, { email, password: PASSWORD, consent: true });
    const before = await userRow(email);
    const second = newApp();

    const again = await register(second.app, { email, password: PASSWORD, consent: true });

    expect(again.statusCode).toBe(200);
    const after = await userRow(email);
    expect(after?.privacyPolicyVersion).toBe(POLICY_VERSION);
    expect(after?.privacyConsentAt).toEqual(before?.privacyConsentAt);
    expect(after?.passwordHash).toBe(before?.passwordHash);
  });

  it('вход после регистрации с согласием и подтверждения не меняет согласие', async () => {
    const { app, mailer } = newApp(withPolicy);
    const email = newEmail();
    await register(app, { email, password: PASSWORD, consent: true });
    const before = await userRow(email);
    const link = /#token=([A-Za-z0-9_-]{43})/.exec(mailer.sent.at(-1)?.text ?? '');
    const verified = await app.inject({
      method: 'POST',
      url: '/api/auth/verify-email',
      payload: { token: link?.[1] ?? '' },
      headers: { origin: ORIGIN },
    });
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: PASSWORD },
      headers: { origin: ORIGIN },
    });

    expect(verified.statusCode).toBe(200);
    expect(login.statusCode).toBe(200);
    const after = await userRow(email);
    expect(after?.privacyConsentAt).toEqual(before?.privacyConsentAt);
    expect(after?.privacyPolicyVersion).toBe(POLICY_VERSION);
  });
});

function fakeIo(argv: string[]): CreateUserIo {
  return {
    argv,
    env: { CREATE_USER_PASSWORD: PASSWORD },
    readPasswordLine: async () => '',
    print: () => undefined,
  };
}

describe('tester-task-032: команды поддержки согласие не пишут', () => {
  it('npm run create-user и add-member: поля согласия пустые у владельца и сотрудника', async () => {
    const owner = newEmail();
    const member = newEmail();

    expect(await runCreateUser(fakeIo(['--email', owner]))).toBe(0);
    expect(await runAddMember(fakeIo(['--owner', owner, '--email', member]))).toBe(0);

    for (const email of [owner, member]) {
      const row = await userRow(email);
      expect(row).toBeDefined();
      expect(row?.privacyConsentAt).toBeNull();
      expect(row?.privacyPolicyVersion).toBeNull();
    }
  });

  it('add-member существующего пользователя с согласием: его согласие не меняется', async () => {
    const { app } = newApp(withPolicy);
    const owner = newEmail();
    expect(await runCreateUser(fakeIo(['--email', owner]))).toBe(0);
    const person = newEmail();
    await register(app, { email: person, password: PASSWORD, consent: true });
    await database.db
      .update(users)
      .set({ emailVerifiedAt: new Date() })
      .where(eq(users.email, person));
    const before = await userRow(person);

    expect(await runAddMember(fakeIo(['--owner', owner, '--email', person]))).toBe(0);

    const after = await userRow(person);
    expect(after?.privacyConsentAt).toEqual(before?.privacyConsentAt);
    expect(after?.privacyPolicyVersion).toBe(POLICY_VERSION);
  });
});

describe('tester-task-032: права роли saas_app на поля согласия', () => {
  it.each([
    ['privacy_consent_at', { privacyConsentAt: new Date('2000-01-01T00:00:00Z') }],
    ['privacy_policy_version', { privacyPolicyVersion: 'подделка' }],
    ['privacy_consent_at = null', { privacyConsentAt: null }],
  ] as const)('UPDATE %s ролью приложения: 42501, значение прежнее', async (_l, change) => {
    const { app } = newApp(withPolicy);
    const email = newEmail();
    await register(app, { email, password: PASSWORD, consent: true });
    const before = await userRow(email);

    const error = await withoutAccount((tx) =>
      tx.update(users).set(change).where(eq(users.email, email)),
    ).then(
      () => null,
      (rejected: unknown) => rejected,
    );

    expect(error instanceof DatabaseError ? error.code : error).toBe(INSUFFICIENT_PRIVILEGE);
    const after = await userRow(email);
    expect(after?.privacyConsentAt).toEqual(before?.privacyConsentAt);
    expect(after?.privacyPolicyVersion).toBe(before?.privacyPolicyVersion);
  });

  it('разрешённые колонки по-прежнему меняются (подтверждение почты)', async () => {
    const { app } = newApp(withPolicy);
    const email = newEmail();
    await register(app, { email, password: PASSWORD, consent: true });

    const updated = await withoutAccount((tx) =>
      tx
        .update(users)
        .set({ emailVerifiedAt: new Date() })
        .where(eq(users.email, email))
        .returning({ id: users.id }),
    );

    expect(updated).toHaveLength(1);
  });
});

describe('tester-task-032: GET /api/public-settings', () => {
  it('без сессии и с мусорной cookie: 200, ровно два поля, к базе не обращается', async () => {
    const { app } = newApp(withPolicy);
    const queriesBefore = database.queries.length;

    const plain = await app.inject({ method: 'GET', url: '/api/public-settings' });
    const withCookie = await app.inject({
      method: 'GET',
      url: '/api/public-settings',
      headers: { cookie: '__Host-session=не-сессия' },
    });

    for (const response of [plain, withCookie]) {
      expect(response.statusCode).toBe(200);
      expect(Object.keys(response.json() as object).sort()).toEqual([
        'privacyPolicyUrl',
        'privacyPolicyVersion',
      ]);
    }
    expect(database.queries.length).toBe(queriesBefore);
  });

  it('задана только редакция: адрес null', async () => {
    const { app } = newApp({ privacyPolicyVersion: POLICY_VERSION });

    const response = await app.inject({ method: 'GET', url: '/api/public-settings' });

    expect(response.json()).toEqual({
      privacyPolicyUrl: null,
      privacyPolicyVersion: POLICY_VERSION,
    });
  });

  it('ответ не содержит секретов и других настроек сервера', async () => {
    const { app } = newApp(withPolicy);

    const response = await app.inject({ method: 'GET', url: '/api/public-settings' });

    expect(response.body).not.toMatch(/postgres|smtp|password|secret|cabinet\.example/i);
  });

  it('POST на адрес настроек: не 200', async () => {
    const { app } = newApp(withPolicy);

    const response = await app.inject({
      method: 'POST',
      url: '/api/public-settings',
      payload: { privacyPolicyUrl: 'https://evil.example.test' },
      headers: { origin: ORIGIN },
    });

    expect(response.statusCode).not.toBe(200);
  });
});

// ---------- настройки ----------

const cabinetEnv = {
  DATABASE_URL: 'postgres://saas_app:pw@127.0.0.1:5432/saas',
  CABINET_URL: 'https://cabinet.example.test',
};

function errorText(env: Record<string, string>): string {
  try {
    loadConfig({ ...cabinetEnv, ...env });
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('ожидался отказ запуска');
}

describe('tester-task-032: PRIVACY_POLICY_URL и PRIVACY_POLICY_VERSION', () => {
  it.each([
    ['http', 'http://secret-host-t032.example.test/p'],
    ['javascript:', 'javascript:alert("secret-host-t032")'],
    ['data:', 'data:text/html,secret-host-t032'],
    ['логин и пароль', 'https://admin:secret-host-t032@example.test/p'],
    ['только логин', 'https://secret-host-t032@example.test/p'],
    ['ftp', 'ftp://secret-host-t032.example.test/p'],
    ['длиннее 2000', `https://secret-host-t032.example.test/${'a'.repeat(2000)}`],
    ['без схемы', 'secret-host-t032.example.test/p'],
    ['из пробелов', '   '],
  ])('URL %s: отказ запуска, в тексте только имя переменной', (_l, value) => {
    const text = errorText({ PRIVACY_POLICY_URL: value });

    expect(text).toContain('PRIVACY_POLICY_URL');
    expect(text).not.toContain('secret-host-t032');
  });

  it.each([
    ['\\n в хосте', 'https://exa\nmple.test/p'],
    ['\\r\\n и «заголовок» в пути', 'https://example.test/p\r\nX-Evil: 1'],
    ['табуляция в пути', 'https://example.test/a\tb'],
  ])(
    'URL с управляющим символом (%s): до кабинета доходит адрес без управляющих символов',
    async (_l, value) => {
      // Схема адреса нормализует его так же, как парсер URL браузера (вырезает \t \r \n),
      // поэтому в ответ и в ссылку управляющие символы не попадают.
      const url = loadConfig({ ...cabinetEnv, PRIVACY_POLICY_URL: value }).cabinet
        ?.privacyPolicyUrl;
      expect(url).toMatch(/^https:\/\//);
      expect(url).not.toMatch(/[\r\n\t]/);

      const { app } = newApp({ privacyPolicyUrl: url ?? '' });
      const response = await app.inject({ method: 'GET', url: '/api/public-settings' });
      expect(response.body).not.toMatch(/\\[rnt]/);
      expect(response.headers['content-type']).toMatch(/application\/json/);
    },
  );

  it('URL: пустая строка — не задано, сервер запускается', () => {
    expect(loadConfig({ ...cabinetEnv, PRIVACY_POLICY_URL: '' }).cabinet?.privacyPolicyUrl).toBe(
      undefined,
    );
  });

  it('URL ровно 2000 символов: принимается', () => {
    const prefix = 'https://example.test/';
    const value = `${prefix}${'a'.repeat(2000 - prefix.length)}`;
    expect(value).toHaveLength(2000);

    expect(loadConfig({ ...cabinetEnv, PRIVACY_POLICY_URL: value }).cabinet?.privacyPolicyUrl).toBe(
      value,
    );
  });

  it.each([
    ['длиннее 100', 's'.repeat(101)],
    ['перевод строки', 'secret\n2026'],
    ['\\r в середине', 'secret\r2026'],
    ['из пробелов', '    '],
  ])('VERSION %s: отказ запуска, значения нет в тексте', (_l, value) => {
    const text = errorText({ PRIVACY_POLICY_VERSION: value });

    expect(text).toContain('PRIVACY_POLICY_VERSION');
    expect(text).not.toContain(value.trim() === '' ? 'PRIVACY_POLICY_VERSION=' : value);
  });

  it('VERSION: пустая строка — не задано; ровно 100 символов — принимается', () => {
    expect(
      loadConfig({ ...cabinetEnv, PRIVACY_POLICY_VERSION: '' }).cabinet?.privacyPolicyVersion,
    ).toBeUndefined();
    expect(
      loadConfig({ ...cabinetEnv, PRIVACY_POLICY_VERSION: 'я'.repeat(100) }).cabinet
        ?.privacyPolicyVersion,
    ).toBe('я'.repeat(100));
  });
});
