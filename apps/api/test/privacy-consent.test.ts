import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq } from 'drizzle-orm';
import { buildApp } from '../src/app.ts';
import { users } from '../src/db/index.ts';
import { addMemberToAccount } from '../src/modules/accounts/members.ts';
import { createVerifiedUser } from '../src/modules/accounts/verified-user.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-032: согласие с политикой обработки данных при регистрации.
// Сервер требует consent: true и записывает у пользователя время согласия и редакцию политики
// из своих настроек (не из запроса). Адрес и редакция политики видны кабинету по публичному адресу.

const ORIGIN = 'https://cabinet.example.test';
const PASSWORD = 'пароль-для-теста-1';
const POLICY_URL = 'https://example.test/privacy';
const POLICY_VERSION = '2026-12-09';

let database: ProductTestDatabase;
let opened: FastifyInstance[] = [];
let emailCounter = 0;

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
  emailCounter += 1;
  return `consent${emailCounter}@example.test`;
}

type PolicySettings = { privacyPolicyUrl?: string; privacyPolicyVersion?: string };

function newApp(policy: PolicySettings = {}) {
  const mailer = new MemoryMailer();
  const app = buildApp({
    cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Сервис', mailer, ...policy },
  });
  opened.push(app);
  return { app, mailer };
}

const withPolicy = { privacyPolicyUrl: POLICY_URL, privacyPolicyVersion: POLICY_VERSION };

function register(app: FastifyInstance, payload: object): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload,
    headers: { origin: ORIGIN },
  });
}

async function userRow(email: string) {
  const [row] = await database.db.select().from(users).where(eq(users.email, email));
  return row;
}

describe('POST /api/auth/register: согласие', () => {
  it.each([
    ['без поля consent', {}],
    ['consent: false', { consent: false }],
    ['consent: "true" строкой', { consent: 'true' }],
  ])('%s: 400 validation_error, пользователя и письма нет', async (_name, extra) => {
    const { app, mailer } = newApp(withPolicy);
    const email = newEmail();

    const response = await register(app, { email, password: PASSWORD, ...extra });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: 'validation_error' });
    expect(await userRow(email)).toBeUndefined();
    expect(mailer.sent).toHaveLength(0);
  });

  it('без согласия: запросов к базе нет, ответ одинаковый для свободной и занятой почты', async () => {
    const { app } = newApp(withPolicy);
    const taken = newEmail();
    expect(
      (await register(app, { email: taken, password: PASSWORD, consent: true })).statusCode,
    ).toBe(200);
    const queriesBefore = database.queries.length;

    const forTaken = await register(app, { email: taken, password: PASSWORD });
    const forFree = await register(app, { email: newEmail(), password: PASSWORD });

    expect(database.queries.length).toBe(queriesBefore);
    expect(forTaken.statusCode).toBe(400);
    expect(forTaken.body).toBe(forFree.body);
  });

  it('с согласием: время согласия и редакция политики из настроек сервера, не из запроса', async () => {
    const { app } = newApp(withPolicy);
    const email = newEmail();
    const before = Date.now();

    const response = await register(app, {
      email,
      password: PASSWORD,
      consent: true,
      privacyPolicyVersion: 'подделка',
      policyVersion: 'подделка',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'email_sent' });
    const row = await userRow(email);
    expect(row?.privacyPolicyVersion).toBe(POLICY_VERSION);
    expect(row?.privacyConsentAt).toBeInstanceOf(Date);
    const consentAt = row?.privacyConsentAt?.getTime() ?? 0;
    expect(consentAt).toBeGreaterThanOrEqual(before - 5_000);
    expect(consentAt).toBeLessThanOrEqual(Date.now() + 5_000);
  });

  it('редакция не задана: время согласия записано, редакция пустая', async () => {
    const { app } = newApp();
    const email = newEmail();

    await register(app, { email, password: PASSWORD, consent: true });

    const row = await userRow(email);
    expect(row?.privacyConsentAt).toBeInstanceOf(Date);
    expect(row?.privacyPolicyVersion).toBeNull();
  });

  it('занятая почта с согласием: тот же ответ, запись прежнего пользователя не меняется', async () => {
    const { app } = newApp(withPolicy);
    const email = newEmail();
    await register(app, { email, password: PASSWORD, consent: true });
    const first = await userRow(email);
    const other = newApp({ privacyPolicyVersion: 'новая' });

    const fresh = await register(other.app, {
      email: newEmail(),
      password: PASSWORD,
      consent: true,
    });
    const taken = await register(other.app, { email, password: PASSWORD, consent: true });

    expect(taken.statusCode).toBe(fresh.statusCode);
    expect(taken.body).toBe(fresh.body);
    const after = await userRow(email);
    expect(after?.privacyPolicyVersion).toBe(POLICY_VERSION);
    expect(after?.privacyConsentAt).toEqual(first?.privacyConsentAt);
  });
});

describe('create-user и add-member согласие не записывают', () => {
  it('createVerifiedUser: поля согласия пустые', async () => {
    const email = newEmail();

    await createVerifiedUser({ email, passwordHash: 'HASH' });

    const row = await userRow(email);
    expect(row?.privacyConsentAt).toBeNull();
    expect(row?.privacyPolicyVersion).toBeNull();
  });

  it('addMemberToAccount: новый сотрудник без согласия', async () => {
    const owner = newEmail();
    const created = await createVerifiedUser({ email: owner, passwordHash: 'HASH' });
    if (!created.created) {
      throw new Error('владелец не создан');
    }
    const member = newEmail();

    await addMemberToAccount({
      accountId: created.accountId,
      email: member,
      newPasswordHash: 'HASH',
    });

    const row = await userRow(member);
    expect(row).toBeDefined();
    expect(row?.privacyConsentAt).toBeNull();
    expect(row?.privacyPolicyVersion).toBeNull();
  });
});

describe('GET /api/public-settings', () => {
  it('заданы: адрес и редакция политики, без сессии', async () => {
    const { app } = newApp(withPolicy);

    const response = await app.inject({ method: 'GET', url: '/api/public-settings' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      privacyPolicyUrl: POLICY_URL,
      privacyPolicyVersion: POLICY_VERSION,
    });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('не заданы: null', async () => {
    const { app } = newApp();

    const response = await app.inject({ method: 'GET', url: '/api/public-settings' });

    expect(response.json()).toEqual({ privacyPolicyUrl: null, privacyPolicyVersion: null });
  });
});
