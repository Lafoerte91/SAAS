import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq } from 'drizzle-orm';
import { meResponseSchema, siteListResponseSchema } from '@saas/shared';
import { runAddMember } from '../src/add-member-command.ts';
import { buildApp } from '../src/app.ts';
import { runCreateUser, type CreateUserIo } from '../src/create-user-command.ts';
import { memberships, userAccounts, users } from '../src/db/index.ts';
import { createAccountWithOwner } from '../src/modules/accounts/accounts.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { verifyPassword } from '../src/modules/auth/password.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// tester, TASK-029: команда add-member, случаи сверх тестов developer.
// 1) Логика (runAddMember) на PGlite ролью saas_app: аргументы, регистр и пробелы в почте,
//    неверный --account, владелец-member в чужом аккаунте, сотрудник уже member в другом
//    аккаунте, пустой пароль, сбой посреди транзакции, права member в кабинете,
//    пароль и хеш не в выводе, create-user после выноса общей функции.
// 2) Точка входа add-member.ts отдельным процессом: база на закрытом локальном порту
//    (127.0.0.1:1), в сеть запросов нет.

const PASSWORD = 'tester-029-ПАРОЛЬ-сотрудника';
const OWNER_PASSWORD = 'tester-029-пароль-владельца';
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
  return `t029-${name}${counter}@example.test`;
}

type Run = { code: number; output: string; stdinReads: number };
type Options = { env?: Record<string, string>; stdin?: string };

function fakeIo(argv: string[], options: Options) {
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

async function addMember(argv: string[], options: Options = {}): Promise<Run> {
  const { io, lines, reads } = fakeIo(argv, options);
  const code = await runAddMember(io);
  return { code, output: lines.join('\n'), stdinReads: reads() };
}

async function createUser(argv: string[], options: Options = {}): Promise<Run> {
  const { io, lines, reads } = fakeIo(argv, options);
  const code = await runCreateUser(io);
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

async function totalUsers(): Promise<number> {
  return (await database.db.select().from(users)).length;
}

async function newOwner(): Promise<{ email: string; userId: string; accountId: string }> {
  const email = newEmail('owner');
  const created = await createUser(['--email', email], {
    env: { CREATE_USER_PASSWORD: OWNER_PASSWORD },
  });
  expect(created.code).toBe(0);
  const user = await findUser(email);
  const [membership] = await membershipsOf(user?.id ?? '');
  return { email, userId: user?.id ?? '', accountId: membership?.accountId ?? '' };
}

const withPassword = { env: { CREATE_USER_PASSWORD: PASSWORD } };

describe('tester-task-029: аргументы', () => {
  it.each([
    ['пусто', []],
    ['только --owner', ['--owner', 'o@example.test']],
    ['только --email', ['--email', 'e@example.test']],
    ['--owner без значения', ['--owner', '--email', 'e@example.test']],
    ['--email без значения', ['--owner', 'o@example.test', '--email']],
    ['неизвестный аргумент', ['--owner', 'o@example.test', '--email', 'e@example.test', '--x']],
    ['короткий -o', ['-o', 'o@example.test', '--email', 'e@example.test']],
    [
      '--role member',
      ['--owner', 'o@example.test', '--email', 'e@example.test', '--role', 'member'],
    ],
    ['--role=owner', ['--owner', 'o@example.test', '--email', 'e@example.test', '--role=owner']],
  ])('%s: код 2, подсказка, stdin не читается', async (_label, argv) => {
    const before = await totalUsers();

    const result = await addMember(argv, { stdin: PASSWORD });

    expect(result.code).toBe(2);
    expect(result.stdinReads).toBe(0);
    expect(result.output).toMatch(/Неверные аргументы/);
    expect(result.output).toMatch(/--owner/);
    expect(await totalUsers()).toBe(before);
  });

  it.each([
    [
      '--password ПАРОЛЬ',
      (o: string, e: string) => ['--owner', o, '--email', e, '--password', PASSWORD],
    ],
    [
      '--password=ПАРОЛЬ',
      (o: string, e: string) => ['--owner', o, '--email', e, `--password=${PASSWORD}`],
    ],
    ['пароль первым', (o: string, e: string) => [PASSWORD, '--owner', o, '--email', e]],
    ['пароль в середине', (o: string, e: string) => ['--owner', o, PASSWORD, '--email', e]],
    ['-p ПАРОЛЬ', (o: string, e: string) => ['--owner', o, '--email', e, '-p', PASSWORD]],
  ])('пароль в аргументах (%s): код 2, не напечатан, сотрудника нет', async (_label, build) => {
    const owner = await newOwner();
    const email = newEmail('argv');

    const result = await addMember(build(owner.email, email), withPassword);

    expect(result.code).toBe(2);
    expect(result.output).not.toContain(PASSWORD);
    expect(await findUser(email)).toBeUndefined();
  });

  it('пустые --owner и --email: код 1, пароль не спрашивается, ничего не создано', async () => {
    const owner = await newOwner();
    const before = await totalUsers();

    const emptyOwner = await addMember(['--owner', '', '--email', newEmail('e')], {
      stdin: PASSWORD,
    });
    const emptyEmail = await addMember(['--owner', owner.email, '--email='], { stdin: PASSWORD });
    const spaces = await addMember(['--owner', owner.email, '--email', '   '], { stdin: PASSWORD });

    for (const result of [emptyOwner, emptyEmail, spaces]) {
      expect(result.code).toBe(1);
      expect(result.stdinReads).toBe(0);
    }
    expect(emptyOwner.output).toMatch(/почты владельца/);
    expect(emptyEmail.output).toMatch(/почты сотрудника/);
    expect(await totalUsers()).toBe(before);
  });

  it('--email дважды: берётся одно значение (последнее), второй пользователь не создаётся', async () => {
    const owner = await newOwner();
    const first = newEmail('dup-first');
    const second = newEmail('dup-second');

    const result = await addMember(
      ['--owner', owner.email, '--email', first, '--email', second],
      withPassword,
    );

    expect(result.code).toBe(0);
    expect(result.output).not.toContain(PASSWORD);
    expect(await findUser(first)).toBeUndefined();
    expect(await findUser(second)).toBeDefined();
  });
});

describe('tester-task-029: почта в разном регистре и с пробелами', () => {
  it('владелец и сотрудник записаны иначе, чем при создании: один и тот же пользователь', async () => {
    const owner = await newOwner();
    const existing = await newOwner();
    const usersBefore = await totalUsers();

    const result = await addMember(
      [
        '--owner',
        `  ${owner.email.toUpperCase()}\t`,
        '--email',
        ` ${existing.email.toUpperCase()} `,
      ],
      withPassword,
    );

    expect(result.code).toBe(0);
    expect(result.stdinReads).toBe(0);
    expect(await totalUsers()).toBe(usersBefore);
    const roles = (await membershipsOf(existing.userId)).map((row) => [row.accountId, row.role]);
    expect(roles).toContainEqual([owner.accountId, 'member']);
    expect(roles).toContainEqual([existing.accountId, 'owner']);
  });

  it('повтор с другим регистром: «уже состоит», дубля нет', async () => {
    const owner = await newOwner();
    const email = newEmail('case');
    expect((await addMember(['--owner', owner.email, '--email', email], withPassword)).code).toBe(
      0,
    );
    const user = await findUser(email);

    const again = await addMember(['--owner', owner.email, '--email', email.toUpperCase()], {
      stdin: PASSWORD,
    });

    expect(again.code).toBe(0);
    expect(again.output).toMatch(/уже состоит/);
    expect(again.stdinReads).toBe(0);
    expect(await membershipsOf(user?.id ?? '')).toHaveLength(1);
    expect(await findUser(email.toUpperCase())).toBeUndefined();
  });
});

describe('tester-task-029: --account', () => {
  it.each([
    ['0', '0'],
    ['-1', '-1'],
    ['дробный', '1.5'],
    ['пустой', ''],
    ['очень длинный', 'a'.repeat(100_000)],
    ['UUID с пробелами', ' 00000000-0000-4000-8000-000000000000 '],
    ['несуществующий UUID', '00000000-0000-4000-8000-000000000000'],
    ['SQL', "' or '1'='1"],
  ])('%s: код 1, список своих аккаунтов, ничего не создано', async (_label, value) => {
    const owner = await newOwner();
    const email = newEmail('acc');

    // Форма --account=значение: иначе parseArgs принял бы «-1» за флаг (это отдельный тест ниже).
    const result = await addMember(
      ['--owner', owner.email, '--email', email, `--account=${value}`],
      withPassword,
    );

    expect(result.code).toBe(1);
    expect(result.output).toContain(owner.accountId);
    expect(result.output.length).toBeLessThan(2_000);
    expect(await findUser(email)).toBeUndefined();
  });

  it('--account -1 через пробел: parseArgs считает «-1» флагом, код 2, ничего не создано', async () => {
    const owner = await newOwner();
    const email = newEmail('acc-flag');

    const result = await addMember(
      ['--owner', owner.email, '--email', email, '--account', '-1'],
      withPassword,
    );

    expect(result.code).toBe(2);
    expect(await findUser(email)).toBeUndefined();
  });

  it('чужой аккаунт: код 1, в выводе нет ни номера, ни названия чужого аккаунта', async () => {
    const owner = await newOwner();
    const stranger = await newOwner();
    const secret = await createAccountWithOwner({
      ownerUserId: stranger.userId,
      name: 'Секретное-название-029',
    });
    const email = newEmail('foreign');

    const result = await addMember(
      ['--owner', owner.email, '--email', email, '--account', secret],
      withPassword,
    );

    expect(result.code).toBe(1);
    expect(result.output).not.toContain(secret);
    expect(result.output).not.toContain(stranger.accountId);
    expect(result.output).not.toContain('Секретное-название-029');
    expect(await findUser(email)).toBeUndefined();
  });

  it('один аккаунт и верный --account: добавляет', async () => {
    const owner = await newOwner();
    const email = newEmail('one');

    const result = await addMember(
      ['--owner', owner.email, '--email', email, '--account', owner.accountId],
      withPassword,
    );

    expect(result.code).toBe(0);
    const user = await findUser(email);
    expect((await membershipsOf(user?.id ?? '')).map((row) => row.accountId)).toEqual([
      owner.accountId,
    ]);
  });
});

describe('tester-task-029: владелец и сотрудник в нескольких аккаунтах', () => {
  it('владелец A является member в аккаунте B: добавить в B через него нельзя', async () => {
    const a = await newOwner();
    const b = await newOwner();
    expect((await addMember(['--owner', b.email, '--email', a.email])).code).toBe(0);
    const email = newEmail('via-a');

    const intoB = await addMember(
      ['--owner', a.email, '--email', email, '--account', b.accountId],
      withPassword,
    );

    expect(intoB.code).toBe(1);
    expect(await findUser(email)).toBeUndefined();

    // Без --account: у A один аккаунт, где он владелец, сотрудник идёт туда, не в B.
    const intoA = await addMember(['--owner', a.email, '--email', email], withPassword);
    expect(intoA.code).toBe(0);
    const user = await findUser(email);
    expect((await membershipsOf(user?.id ?? '')).map((row) => row.accountId)).toEqual([
      a.accountId,
    ]);
  });

  it('пользователь только member (своего аккаунта нет) не может быть --owner', async () => {
    const owner = await newOwner();
    const member = newEmail('member-only');
    expect((await addMember(['--owner', owner.email, '--email', member], withPassword)).code).toBe(
      0,
    );
    const email = newEmail('via-member');

    const result = await addMember(
      ['--owner', member, '--email', email, '--account', owner.accountId],
      withPassword,
    );

    expect(result.code).toBe(1);
    expect(result.output).toMatch(/не владелец/);
    expect(await findUser(email)).toBeUndefined();
  });

  it('сотрудник уже member в другом аккаунте: добавляется в этот, пароль прежний, прежнее членство цело', async () => {
    const a = await newOwner();
    const b = await newOwner();
    const email = newEmail('both');
    expect((await addMember(['--owner', a.email, '--email', email], withPassword)).code).toBe(0);
    const before = await findUser(email);

    const result = await addMember(['--owner', b.email, '--email', email], {
      env: { CREATE_USER_PASSWORD: 'совсем-другой-пароль-029' },
      stdin: 'ещё-один-пароль-029',
    });

    expect(result.code).toBe(0);
    expect(result.stdinReads).toBe(0);
    expect(result.output).toMatch(/Пароль прежний/);
    const after = await findUser(email);
    expect(after?.passwordHash).toBe(before?.passwordHash);
    expect(await verifyPassword(after?.passwordHash, PASSWORD)).toBe(true);
    const rows = (await membershipsOf(after?.id ?? '')).map((row) => [row.accountId, row.role]);
    expect(rows.sort()).toEqual(
      [
        [a.accountId, 'member'],
        [b.accountId, 'member'],
      ].sort(),
    );
    expect(await pointersOf(after?.id ?? '')).toHaveLength(2);
  });

  it('владелец аккаунта A добавляется в B: в A остаётся owner, в B становится member', async () => {
    const a = await newOwner();
    const b = await newOwner();

    const result = await addMember(['--owner', b.email, '--email', a.email]);

    expect(result.code).toBe(0);
    const rows = (await membershipsOf(a.userId)).map((row) => [row.accountId, row.role]);
    expect(rows).toContainEqual([a.accountId, 'owner']);
    expect(rows).toContainEqual([b.accountId, 'member']);
  });
});

describe('tester-task-029: пароль нового сотрудника', () => {
  it.each([
    ['пустой stdin', { stdin: '' }],
    ['пустая переменная и пустой stdin', { env: { CREATE_USER_PASSWORD: '' }, stdin: '' }],
    ['9 символов из stdin', { stdin: '123456789' }],
    ['9 символов из переменной', { env: { CREATE_USER_PASSWORD: '123456789' } }],
    ['257 символов', { env: { CREATE_USER_PASSWORD: 'п'.repeat(257) } }],
  ])('%s: код 1, ничего не записано, пароль не напечатан', async (_label, options: Options) => {
    const owner = await newOwner();
    const email = newEmail('weak');
    const before = await totalUsers();
    const ownerRows = await membershipsOf(owner.userId);

    const result = await addMember(['--owner', owner.email, '--email', email], options);

    expect(result.code).toBe(1);
    expect(result.output).toMatch(/Пароль не подходит/);
    const raw = options.env?.['CREATE_USER_PASSWORD'] ?? options.stdin ?? '';
    if (raw !== '') {
      expect(result.output).not.toContain(raw);
    }
    expect(await findUser(email)).toBeUndefined();
    expect(await totalUsers()).toBe(before);
    expect(await membershipsOf(owner.userId)).toEqual(ownerRows);
  });

  it('ровно 10 символов: сотрудник создан и пароль подходит', async () => {
    const owner = await newOwner();
    const email = newEmail('ten');

    const result = await addMember(['--owner', owner.email, '--email', email], {
      stdin: '0123456789',
    });

    expect(result.code).toBe(0);
    expect(await verifyPassword((await findUser(email))?.passwordHash, '0123456789')).toBe(true);
  });
});

describe('tester-task-029: сбой посреди транзакции', () => {
  it('ошибка при записи указателя: ни пользователя, ни членства не остаётся', async () => {
    const owner = await newOwner();
    const email = newEmail('boom');
    // Сбой на последнем шаге транзакции (вставка в user_accounts) для этой почты.
    await database.client.exec(`
      create or replace function tester029_fail() returns trigger
      language plpgsql security definer as $$
      begin
        if exists (select 1 from users where id = new.user_id and email = '${email}') then
          raise exception 'tester029 сбой';
        end if;
        return new;
      end $$;
      create trigger tester029_fail before insert on user_accounts
        for each row execute function tester029_fail();
    `);
    try {
      const usersBefore = await totalUsers();

      await expect(
        addMember(['--owner', owner.email, '--email', email], withPassword),
      ).rejects.toThrow();

      expect(await findUser(email)).toBeUndefined();
      expect(await totalUsers()).toBe(usersBefore);
      const ownerAccountRows = await database.db
        .select()
        .from(memberships)
        .where(eq(memberships.accountId, owner.accountId));
      expect(ownerAccountRows.map((row) => row.userId)).toEqual([owner.userId]);
    } finally {
      await database.client.exec(`
        drop trigger tester029_fail on user_accounts;
        drop function tester029_fail();
      `);
    }

    // После сбоя повтор проходит.
    const retry = await addMember(['--owner', owner.email, '--email', email], withPassword);
    expect(retry.code).toBe(0);
  });
});

describe('tester-task-029: вывод без пароля и хеша', () => {
  it('новый и существующий сотрудник, повтор: в выводе нет пароля, хеша и argon2', async () => {
    const owner = await newOwner();
    const email = newEmail('out');
    const existing = await newOwner();

    const created = await addMember(['--owner', owner.email, '--email', email], {
      stdin: PASSWORD,
    });
    const linked = await addMember(['--owner', owner.email, '--email', existing.email]);
    const again = await addMember(['--owner', owner.email, '--email', email], withPassword);

    const all = [created, linked, again].map((run) => run.output).join('\n');
    expect([created.code, linked.code, again.code]).toEqual([0, 0, 0]);
    const newHash = (await findUser(email))?.passwordHash ?? 'нет-хеша';
    const oldHash = (await findUser(existing.email))?.passwordHash ?? 'нет-хеша';
    expect(all).not.toContain(PASSWORD);
    expect(all).not.toContain(OWNER_PASSWORD);
    expect(all).not.toContain(newHash);
    expect(all).not.toContain(oldHash);
    expect(all).not.toMatch(/argon2/i);
  });

  it('пароль не попадает в параметры запросов к базе', async () => {
    const owner = await newOwner();
    const from = database.queries.length;

    const result = await addMember(['--owner', owner.email, '--email', newEmail('q')], {
      stdin: PASSWORD,
    });

    expect(result.code).toBe(0);
    expect(JSON.stringify(database.queries.slice(from))).not.toContain(PASSWORD);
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

function newApp(): FastifyInstance {
  const app = buildApp({
    cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Тест', mailer: new MemoryMailer() },
  });
  opened.push(app);
  return app;
}

describe('tester-task-029: сотрудник не может действовать как владелец', () => {
  it('создать и удалить сайт: 403, сайт владельца на месте', async () => {
    const owner = await newOwner();
    const email = newEmail('staff');
    expect((await addMember(['--owner', owner.email, '--email', email], withPassword)).code).toBe(
      0,
    );
    const app = newApp();
    const ownerCookie = sessionCookie(await login(app, owner.email, OWNER_PASSWORD));
    const domain = `t029-own${counter}.example.test`;
    const createdByOwner = await app.inject({
      method: 'POST',
      url: '/api/sites',
      headers: { cookie: ownerCookie, origin: ORIGIN },
      payload: { domain, metrikaCounterId: '' },
    });
    expect(createdByOwner.statusCode).toBe(201);

    const memberLogin = await login(app, email, PASSWORD);
    expect(memberLogin.statusCode).toBe(200);
    const cookie = sessionCookie(memberLogin);
    const me = meResponseSchema.parse(
      (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json(),
    );
    expect(me.currentAccount?.accountId).toBe(owner.accountId);
    expect(me.currentAccount?.role).toBe('member');
    const listed = siteListResponseSchema.parse(
      (await app.inject({ method: 'GET', url: '/api/sites', headers: { cookie } })).json(),
    );
    const site = listed.sites.find((row) => row.domain === domain);
    expect(site).toBeDefined();

    const create = await app.inject({
      method: 'POST',
      url: '/api/sites',
      headers: { cookie, origin: ORIGIN },
      payload: { domain: `t029-staff${counter}.example.test`, metrikaCounterId: '' },
    });
    const remove = await app.inject({
      method: 'DELETE',
      url: `/api/sites/${site?.id ?? ''}`,
      headers: { cookie, origin: ORIGIN },
    });

    expect(create.statusCode).toBe(403);
    expect(remove.statusCode).toBe(403);
    const after = siteListResponseSchema.parse(
      (await app.inject({ method: 'GET', url: '/api/sites', headers: { cookie } })).json(),
    );
    expect(after.sites.map((row) => row.domain)).toEqual([domain]);
  });
});

describe('tester-task-029: create-user после выноса readNewPasswordHash', () => {
  it('почта сотрудника, добавленного add-member: create-user отказывает, членство не меняется', async () => {
    const owner = await newOwner();
    const email = newEmail('cu');
    expect((await addMember(['--owner', owner.email, '--email', email], withPassword)).code).toBe(
      0,
    );
    const before = await findUser(email);

    const result = await createUser(['--email', email], {
      env: { CREATE_USER_PASSWORD: 'другой-пароль-create-user' },
    });

    expect(result.code).toBe(1);
    expect(result.output).toMatch(/уже есть/);
    const after = await findUser(email);
    expect(after?.passwordHash).toBe(before?.passwordHash);
    expect((await membershipsOf(after?.id ?? '')).map((row) => row.role)).toEqual(['member']);
  });

  it('create-user: подсказка про stdin, слабый пароль код 1, пароль не в выводе', async () => {
    const email = newEmail('cu-weak');

    const weak = await createUser(['--email', email], { stdin: 'короткий' });
    const ok = await createUser(['--email', email], { stdin: PASSWORD });

    expect(weak.code).toBe(1);
    expect(weak.output).toMatch(/Введите пароль/);
    expect(weak.output).toMatch(/Пароль не подходит/);
    expect(weak.output).not.toContain('короткий');
    expect(ok.code).toBe(0);
    expect(ok.output).not.toContain(PASSWORD);
    const user = await findUser(email);
    expect((await membershipsOf(user?.id ?? '')).map((row) => row.role)).toEqual(['owner']);
  });
});

// ---------- точка входа отдельным процессом ----------

const entryFile = fileURLToPath(new URL('../src/add-member.ts', import.meta.url));
const PROCESS_LIMIT = 60_000;
// Закрытый локальный порт: соединение с базой не установится, в сеть запрос не уходит.
const UNREACHABLE_DB = 'postgres://saas_app:db-pass-029@127.0.0.1:1/saas';

type ProcessResult = { code: number | null; stdout: string; stderr: string };

function runEntry(
  args: string[],
  env: Record<string, string>,
  stdin?: string,
): Promise<ProcessResult> {
  const childEnv: Record<string, string | undefined> = { ...process.env, ...env };
  for (const name of ['DATABASE_URL', 'CREATE_USER_PASSWORD', 'MIGRATION_DATABASE_URL']) {
    if (!(name in env)) {
      delete childEnv[name];
    }
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', entryFile, ...args], {
      env: childEnv,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => child.kill(), PROCESS_LIMIT);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (stdin !== undefined) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

const OWNER_ARGS = ['--owner', 'o029@example.test', '--email', 'e029@example.test'];

describe.concurrent('tester-task-029: add-member.ts отдельным процессом', () => {
  it(
    '--password в аргументах: код 2, пароля нет ни в stdout, ни в stderr',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runEntry([...OWNER_ARGS, '--password', PASSWORD], {
        DATABASE_URL: UNREACHABLE_DB,
      });

      expect(result.code).toBe(2);
      expect(result.stdout + result.stderr).not.toContain(PASSWORD);
      expect(result.stderr).toMatch(/Неверные аргументы/);
    },
  );

  it('--role owner: код 2', { timeout: PROCESS_LIMIT + 15_000 }, async () => {
    const result = await runEntry([...OWNER_ARGS, '--role', 'owner'], {
      DATABASE_URL: UNREACHABLE_DB,
    });

    expect(result.code).toBe(2);
  });

  it(
    'нет DATABASE_URL: код 2, имя переменной в сообщении, пароль не напечатан',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runEntry([...OWNER_ARGS], { CREATE_USER_PASSWORD: PASSWORD });

      expect(result.code).toBe(2);
      expect(result.stderr).toContain('DATABASE_URL');
      expect(result.stdout + result.stderr).not.toContain(PASSWORD);
    },
  );

  it(
    'база недоступна: код 1, короткое сообщение, ни пароля, ни пароля базы в выводе, stdout пуст',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runEntry(
        [...OWNER_ARGS],
        { DATABASE_URL: UNREACHABLE_DB, CREATE_USER_PASSWORD: PASSWORD },
        `${PASSWORD}\n`,
      );

      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/Сотрудник не добавлен/);
      expect(result.stdout).toBe('');
      const all = result.stdout + result.stderr;
      expect(all).not.toContain(PASSWORD);
      expect(all).not.toContain('db-pass-029');
    },
  );
});
