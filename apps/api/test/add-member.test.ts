import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq } from 'drizzle-orm';
import { createSiteRequestSchema, meResponseSchema, siteListResponseSchema } from '@saas/shared';
import { runAddMember } from '../src/add-member-command.ts';
import { buildApp } from '../src/app.ts';
import { runCreateUser, type CreateUserIo } from '../src/create-user-command.ts';
import { memberships, userAccounts, users, withAccount } from '../src/db/index.ts';
import { createAccountWithOwner } from '../src/modules/accounts/accounts.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { verifyPassword } from '../src/modules/auth/password.ts';
import { createSite } from '../src/modules/sites/sites.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-029: команда add-member добавляет сотрудника (роль member) в существующий аккаунт.
// Аккаунт ищется по почте владельца. Пароль нового сотрудника тем же способом, что у
// create-user: переменная CREATE_USER_PASSWORD или стандартный ввод, не аргументы.
// База PGlite, приложение работает ролью saas_app (помощник createProductTestDatabase).

const PASSWORD = 'сотрудник-надёжный-пароль-7';
const OWNER_PASSWORD = 'владелец-надёжный-пароль-1';
const ORIGIN = 'https://cabinet.example.test';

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

function newEmail(name: string): string {
  counter += 1;
  return `${name}${counter}@example.test`;
}

type Run = { code: number; output: string; stdinReads: number };

function fakeIo(
  argv: string[],
  options: { env?: Record<string, string>; stdin?: string },
): { io: CreateUserIo; lines: string[]; reads: () => number } {
  const lines: string[] = [];
  let stdinReads = 0;
  const io: CreateUserIo = {
    argv,
    env: options.env ?? {},
    readPasswordLine: async () => {
      stdinReads += 1;
      return options.stdin ?? '';
    },
    print: (line) => lines.push(line),
  };
  return { io, lines, reads: () => stdinReads };
}

async function addMember(
  argv: string[],
  options: { env?: Record<string, string>; stdin?: string } = {},
): Promise<Run> {
  const { io, lines, reads } = fakeIo(argv, options);
  const code = await runAddMember(io);
  return { code, output: lines.join('\n'), stdinReads: reads() };
}

async function findUser(email: string) {
  const [row] = await database.db.select().from(users).where(eq(users.email, email));
  return row;
}

async function membershipsOf(userId: string) {
  return database.db.select().from(memberships).where(eq(memberships.userId, userId));
}

async function pointersOf(userId: string) {
  return database.db.select().from(userAccounts).where(eq(userAccounts.userId, userId));
}

// Владелец со своим аккаунтом, созданный командой create-user.
async function newOwner(): Promise<{ email: string; userId: string; accountId: string }> {
  const email = newEmail('owner');
  const { io } = fakeIo(['--email', email], { env: { CREATE_USER_PASSWORD: OWNER_PASSWORD } });
  expect(await runCreateUser(io)).toBe(0);
  const user = await findUser(email);
  const [membership] = await membershipsOf(user?.id ?? '');
  return { email, userId: user?.id ?? '', accountId: membership?.accountId ?? '' };
}

const withPassword = { env: { CREATE_USER_PASSWORD: PASSWORD } };

describe('npm run add-member: новый сотрудник', () => {
  it('создаётся подтверждённый пользователь, роль member в аккаунте владельца, своего аккаунта нет', async () => {
    const owner = await newOwner();
    const email = newEmail('member');

    const result = await addMember(
      ['--owner', owner.email.toUpperCase(), '--email', ` ${email.toUpperCase()} `],
      withPassword,
    );

    expect(result.code).toBe(0);
    expect(result.stdinReads).toBe(0);
    const user = await findUser(email);
    expect(user?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(await verifyPassword(user?.passwordHash, PASSWORD)).toBe(true);
    const rows = await membershipsOf(user?.id ?? '');
    expect(rows).toEqual([
      { accountId: owner.accountId, userId: user?.id, role: 'member', receivesReport: false },
    ]);
    expect(await pointersOf(user?.id ?? '')).toHaveLength(1);
  });

  it('без переменной пароль читается из стандартного ввода и не печатается', async () => {
    const owner = await newOwner();
    const email = newEmail('stdin');

    const result = await addMember(['--owner', owner.email, '--email', email], {
      stdin: PASSWORD,
    });

    expect(result.code).toBe(0);
    expect(result.stdinReads).toBe(1);
    expect(result.output).not.toContain(PASSWORD);
    const user = await findUser(email);
    expect(await verifyPassword(user?.passwordHash, PASSWORD)).toBe(true);
  });

  it('короткий пароль: ошибка, пользователь не создан', async () => {
    const owner = await newOwner();
    const email = newEmail('short');

    const result = await addMember(['--owner', owner.email, '--email', email], {
      env: { CREATE_USER_PASSWORD: 'short' },
    });

    expect(result.code).not.toBe(0);
    expect(await findUser(email)).toBeUndefined();
  });

  it('пароль в аргументах не принимается и не печатается', async () => {
    const owner = await newOwner();
    const email = newEmail('argv');

    const withFlag = await addMember(
      ['--owner', owner.email, '--email', email, '--password', PASSWORD],
      withPassword,
    );
    const positional = await addMember(['--owner', owner.email, '--email', email, PASSWORD]);

    expect(withFlag.code).toBe(2);
    expect(positional.code).toBe(2);
    expect(withFlag.output + positional.output).not.toContain(PASSWORD);
    expect(await findUser(email)).toBeUndefined();
  });
});

describe('npm run add-member: существующий пользователь', () => {
  it('только привязывается к аккаунту, пароль не меняется, пароль не спрашивается', async () => {
    const owner = await newOwner();
    const existing = await newOwner();

    const result = await addMember(['--owner', owner.email, '--email', existing.email], {
      env: { CREATE_USER_PASSWORD: PASSWORD },
      stdin: PASSWORD,
    });

    expect(result.code).toBe(0);
    expect(result.stdinReads).toBe(0);
    const user = await findUser(existing.email);
    expect(await verifyPassword(user?.passwordHash, OWNER_PASSWORD)).toBe(true);
    const rows = await membershipsOf(existing.userId);
    expect(rows.map((row) => [row.accountId, row.role]).sort()).toEqual(
      [
        [existing.accountId, 'owner'],
        [owner.accountId, 'member'],
      ].sort(),
    );
    expect(await pointersOf(existing.userId)).toHaveLength(2);
  });

  it('повтор: сообщение, код 0, ничего не меняется', async () => {
    const owner = await newOwner();
    const email = newEmail('twice');
    expect((await addMember(['--owner', owner.email, '--email', email], withPassword)).code).toBe(
      0,
    );
    const user = await findUser(email);

    const again = await addMember(['--owner', owner.email, '--email', email], {
      env: { CREATE_USER_PASSWORD: 'другой-пароль-длинный' },
    });

    expect(again.code).toBe(0);
    expect(again.output).toMatch(/уже состоит/);
    expect(await membershipsOf(user?.id ?? '')).toHaveLength(1);
    expect(await pointersOf(user?.id ?? '')).toHaveLength(1);
    const after = await findUser(email);
    expect(after?.passwordHash).toBe(user?.passwordHash);
  });

  it('почта не подтверждена (регистрация через сайт без письма): код 1, ничего не записано', async () => {
    const owner = await newOwner();
    const email = newEmail('unverified');
    const app = buildApp({
      cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Тест', mailer: new MemoryMailer() },
    });
    opened.push(app);
    const registered = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: { origin: ORIGIN },
      payload: { email, password: OWNER_PASSWORD, consent: true },
    });
    expect(registered.statusCode).toBe(200);
    const before = await findUser(email);

    const result = await addMember(['--owner', owner.email, '--email', email], withPassword);

    expect(result.code).toBe(1);
    expect(result.output).toMatch(/не подтверждена/);
    expect(result.output).not.toMatch(/добавлен в аккаунт/);
    expect(result.stdinReads).toBe(0);
    const rows = await membershipsOf(before?.id ?? '');
    expect(rows.some((row) => row.accountId === owner.accountId)).toBe(false);
    const pointers = await pointersOf(before?.id ?? '');
    expect(pointers.some((row) => row.accountId === owner.accountId)).toBe(false);
    const after = await findUser(email);
    expect(after?.emailVerifiedAt).toBeNull();
    expect(after?.passwordHash).toBe(before?.passwordHash);
  });

  it('название аккаунта в выводе в кавычках JSON: служебные символы терминала не срабатывают', async () => {
    const owner = await newOwner();
    await createAccountWithOwner({ ownerUserId: owner.userId, name: 'Плохое\u001b[31mимя' });

    const result = await addMember(['--owner', owner.email, '--email', newEmail('esc')]);

    expect(result.code).toBe(1);
    expect(result.output).not.toContain('\u001b');
    expect(result.output).toContain('"Плохое\\u001b[31mимя"');
  });

  it('владелец сам себя: уже состоит, роль owner не меняется на member', async () => {
    const owner = await newOwner();

    const result = await addMember(['--owner', owner.email, '--email', owner.email]);

    expect(result.code).toBe(0);
    expect(result.output).toMatch(/уже состоит/);
    const [row] = await membershipsOf(owner.userId);
    expect(row?.role).toBe('owner');
  });
});

describe('npm run add-member: ошибки', () => {
  it('нет пользователя с почтой владельца: ошибка, сотрудник не создан', async () => {
    const email = newEmail('nobody-member');

    const result = await addMember(['--owner', newEmail('nobody'), '--email', email], withPassword);

    expect(result.code).toBe(1);
    expect(result.output).toMatch(/нет/);
    expect(await findUser(email)).toBeUndefined();
  });

  it('пользователь не владелец ни одного аккаунта: ошибка', async () => {
    const owner = await newOwner();
    const member = newEmail('only-member');
    await addMember(['--owner', owner.email, '--email', member], withPassword);
    const email = newEmail('via-member');

    const result = await addMember(['--owner', member, '--email', email], withPassword);

    expect(result.code).toBe(1);
    expect(result.output).toMatch(/не владелец/);
    expect(await findUser(email)).toBeUndefined();
  });

  it('владелец нескольких аккаунтов: список и подсказка --account, без угадывания', async () => {
    const owner = await newOwner();
    const second = await createAccountWithOwner({ ownerUserId: owner.userId, name: 'Второй' });
    const email = newEmail('many');

    const result = await addMember(['--owner', owner.email, '--email', email], withPassword);

    expect(result.code).toBe(1);
    expect(result.output).toContain(owner.accountId);
    expect(result.output).toContain(second);
    expect(result.output).toContain('--account');
    expect(await findUser(email)).toBeUndefined();

    const chosen = await addMember(
      ['--owner', owner.email, '--email', email, '--account', second.toUpperCase()],
      withPassword,
    );

    expect(chosen.code).toBe(0);
    const user = await findUser(email);
    const rows = await membershipsOf(user?.id ?? '');
    expect(rows.map((row) => [row.accountId, row.role])).toEqual([[second, 'member']]);
  });

  it('--account чужого аккаунта или не номер: ошибка, ничего не создано', async () => {
    const owner = await newOwner();
    const stranger = await newOwner();
    const email = newEmail('foreign');

    const foreign = await addMember(
      ['--owner', owner.email, '--email', email, '--account', stranger.accountId],
      withPassword,
    );
    const garbage = await addMember(
      ['--owner', owner.email, '--email', email, '--account', 'не-номер'],
      withPassword,
    );

    expect(foreign.code).toBe(1);
    expect(garbage.code).toBe(1);
    expect(await findUser(email)).toBeUndefined();
  });

  it('неверная почта сотрудника или владельца: ошибка', async () => {
    const owner = await newOwner();

    expect(
      (await addMember(['--owner', owner.email, '--email', 'не-почта'], withPassword)).code,
    ).toBe(1);
    expect(
      (await addMember(['--owner', 'не-почта', '--email', newEmail('x')], withPassword)).code,
    ).toBe(1);
  });

  it('нет --owner или --email, попытка задать роль: неверный запуск', async () => {
    const owner = await newOwner();
    const email = newEmail('role');

    expect((await addMember(['--email', email], withPassword)).code).toBe(2);
    expect((await addMember(['--owner', owner.email], withPassword)).code).toBe(2);
    const role = await addMember(
      ['--owner', owner.email, '--email', email, '--role', 'owner'],
      withPassword,
    );

    expect(role.code).toBe(2);
    expect(await findUser(email)).toBeUndefined();
  });
});

function login(app: FastifyInstance, email: string, password: string) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { origin: ORIGIN },
    payload: { email, password },
  });
}

function sessionCookie(response: LightMyRequestResponse): string {
  const header = response.headers['set-cookie'];
  const text = Array.isArray(header) ? header.join('\n') : (header ?? '');
  const match = /__Host-session=([A-Za-z0-9_-]+)/.exec(text);
  if (match === null) {
    throw new Error('в ответе нет cookie сессии');
  }
  return `__Host-session=${match[1]}`;
}

async function addSite(accountId: string, domain: string): Promise<void> {
  const input = createSiteRequestSchema.parse({ domain });
  await withAccount(accountId, (tx) => createSite(tx, accountId, input));
}

describe('npm run add-member: сотрудник в кабинете', () => {
  it('входит, видит аккаунт владельца (member) и его сайт, чужого не видит', async () => {
    const owner = await newOwner();
    const stranger = await newOwner();
    const ownDomain = `own${counter}.example.test`;
    await addSite(owner.accountId, ownDomain);
    await addSite(stranger.accountId, `foreign${counter}.example.test`);
    const email = newEmail('cabinet');
    expect((await addMember(['--owner', owner.email, '--email', email], withPassword)).code).toBe(
      0,
    );
    const app = buildApp({
      cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Тест', mailer: new MemoryMailer() },
    });
    opened.push(app);

    const response = await login(app, email, PASSWORD);
    expect(response.statusCode).toBe(200);
    const cookie = sessionCookie(response);
    const me = meResponseSchema.parse(
      (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json(),
    );
    const sites = siteListResponseSchema.parse(
      (await app.inject({ method: 'GET', url: '/api/sites', headers: { cookie } })).json(),
    );

    expect(me.accounts.map((account) => [account.accountId, account.role])).toEqual([
      [owner.accountId, 'member'],
    ]);
    expect(sites.sites.map((site) => site.domain)).toEqual([ownDomain]);
  });
});
