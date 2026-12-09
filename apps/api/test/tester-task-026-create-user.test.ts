import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq } from 'drizzle-orm';
import { meResponseSchema } from '@saas/shared';
import { buildApp } from '../src/app.ts';
import { runCreateUser, type CreateUserIo } from '../src/create-user-command.ts';
import { users } from '../src/db/index.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { captureLogs } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// tester, TASK-026: команда create-user.
// 1) Логика (runCreateUser) на PGlite ролью saas_app: пароль из переменной и stdin, слабый
//    пароль, неверная почта, занятая почта; пароль нигде не виден; созданный пользователь
//    входит через /api/auth/login и видит свой аккаунт.
// 2) Точка входа create-user.ts отдельным процессом: пароль в аргументах отклоняется
//    и не печатается ни в stdout, ни в stderr. База для процесса недоступна
//    (127.0.0.1:1, локальный закрытый порт), запросов во внешнюю сеть нет.

const PASSWORD = 'tester-026-ПАРОЛЬ-надёжный';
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

function newEmail(): string {
  counter += 1;
  return `tester026-${counter}@example.test`;
}

type Run = { code: number; output: string; stdinReads: number };

async function run(
  argv: string[],
  options: { env?: Record<string, string>; stdin?: string } = {},
): Promise<Run> {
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
  const code = await runCreateUser(io);
  return { code, output: lines.join('\n'), stdinReads };
}

async function userCount(email: string): Promise<number> {
  const rows = await database.db.select().from(users).where(eq(users.email, email));
  return rows.length;
}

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

describe('tester-task-026: пароль из переменной и из stdin', () => {
  it('переменная задана: stdin не читается, пароль из переменной', async () => {
    const email = newEmail();

    const result = await run(['--email', email], {
      env: { CREATE_USER_PASSWORD: PASSWORD },
      stdin: 'другой-пароль-из-stdin',
    });

    expect(result.code).toBe(0);
    expect(result.stdinReads).toBe(0);
  });

  it('переменная пустая (CREATE_USER_PASSWORD=): пароль берётся из stdin', async () => {
    const result = await run(['--email', newEmail()], {
      env: { CREATE_USER_PASSWORD: '' },
      stdin: PASSWORD,
    });

    expect(result.code).toBe(0);
    expect(result.stdinReads).toBe(1);
    expect(result.output).not.toContain(PASSWORD);
  });

  it('stdin пустой (конец ввода): пароль не подходит, пользователя нет', async () => {
    const email = newEmail();

    const result = await run(['--email', email], { stdin: '' });

    expect(result.code).toBe(1);
    expect(result.output).toMatch(/Пароль не подходит/);
    expect(await userCount(email)).toBe(0);
  });

  it('перед чтением stdin выводится подсказка, в ней нет пароля', async () => {
    const result = await run(['--email', newEmail()], { stdin: PASSWORD });

    expect(result.output).toMatch(/Введите пароль/);
    expect(result.output).not.toContain(PASSWORD);
  });
});

describe('tester-task-026: слабый пароль', () => {
  it.each([
    ['9 символов', '123456789'],
    ['257 символов', 'п'.repeat(257)],
  ])('%s: код 1, пользователь не создан, пароль не напечатан', async (_label, password) => {
    const email = newEmail();

    const viaEnv = await run(['--email', email], { env: { CREATE_USER_PASSWORD: password } });
    const viaStdin = await run(['--email', email], { stdin: password });

    for (const result of [viaEnv, viaStdin]) {
      expect(result.code).toBe(1);
      expect(result.output).not.toContain(password);
    }
    expect(await userCount(email)).toBe(0);
  });

  it('ровно 10 символов: принимается (граница ТЗ 6.1)', async () => {
    const email = newEmail();

    const result = await run(['--email', email], { env: { CREATE_USER_PASSWORD: '0123456789' } });

    expect(result.code).toBe(0);
    expect(await userCount(email)).toBe(1);
  });

  it('ровно 256 символов: принимается', async () => {
    const email = newEmail();

    const result = await run(['--email', email], {
      env: { CREATE_USER_PASSWORD: 'x'.repeat(256) },
    });

    expect(result.code).toBe(0);
  });
});

describe('tester-task-026: неверная почта и аргументы', () => {
  it.each([
    'не-почта',
    '',
    '@example.test',
    'a@',
    'a b@example.test',
    `${'a'.repeat(250)}@example.test`,
  ])('почта %j: код 1, пароль не запрашивается', async (email) => {
    const result = await run(['--email', email], { stdin: PASSWORD });

    expect(result.code).toBe(1);
    expect(result.stdinReads).toBe(0);
    expect(result.output).toMatch(/Неверный адрес почты/);
  });

  it.each([
    [[]],
    [['--email']],
    [['--mail', 'x@example.test']],
    [['--email', 'x@example.test', '--email-confirm', 'x']],
    [['-e', 'x@example.test']],
  ])('неверные аргументы %j: код 2, подсказка, stdin не читается', async (argv) => {
    const result = await run(argv, { stdin: PASSWORD });

    expect(result.code).toBe(2);
    expect(result.stdinReads).toBe(0);
    expect(result.output).toMatch(/CREATE_USER_PASSWORD/);
  });

  it.each([
    ['--password ПАРОЛЬ', ['--email', 'arg1@example.test', '--password', PASSWORD]],
    ['--password=ПАРОЛЬ', ['--email', 'arg2@example.test', `--password=${PASSWORD}`]],
    ['пароль первым', [PASSWORD, '--email', 'arg3@example.test']],
    ['--email=почта ПАРОЛЬ', ['--email=arg4@example.test', PASSWORD]],
    ['-p ПАРОЛЬ', ['--email', 'arg5@example.test', '-p', PASSWORD]],
  ])('пароль в аргументах (%s): код 2, пароль не напечатан, пользователя нет', async (_l, argv) => {
    const result = await run(argv, { env: { CREATE_USER_PASSWORD: PASSWORD } });

    expect(result.code).toBe(2);
    expect(result.output).not.toContain(PASSWORD);
    expect(await userCount('arg1@example.test')).toBe(0);
    expect(await userCount('arg2@example.test')).toBe(0);
    expect(await userCount('arg3@example.test')).toBe(0);
    expect(await userCount('arg4@example.test')).toBe(0);
    expect(await userCount('arg5@example.test')).toBe(0);
  });
});

describe('tester-task-026: существующая почта', () => {
  it('почта уже есть (другой регистр и пробелы): код 1, старый пароль не перезаписан', async () => {
    const email = newEmail();
    expect((await run(['--email', email], { env: { CREATE_USER_PASSWORD: PASSWORD } })).code).toBe(
      0,
    );
    const [before] = await database.db.select().from(users).where(eq(users.email, email));

    const again = await run(['--email', `  ${email.toUpperCase()} `], {
      env: { CREATE_USER_PASSWORD: 'совсем-другой-пароль-2' },
    });

    expect(again.code).toBe(1);
    expect(again.output).toMatch(/уже есть/);
    expect(again.output).not.toContain('совсем-другой-пароль-2');
    const [after] = await database.db.select().from(users).where(eq(users.email, email));
    expect(after?.passwordHash).toBe(before?.passwordHash);
    expect(await userCount(email)).toBe(1);
  });

  it('почта занята пользователем, зарегистрированным через сайт без подтверждения: не подтверждается командой', async () => {
    const email = newEmail();
    await database.db.insert(users).values({ email, passwordHash: 'HASH', emailVerifiedAt: null });

    const result = await run(['--email', email], { env: { CREATE_USER_PASSWORD: PASSWORD } });

    expect(result.code).toBe(1);
    const [row] = await database.db.select().from(users).where(eq(users.email, email));
    expect(row?.emailVerifiedAt).toBeNull();
    expect(row?.passwordHash).toBe('HASH');
  });
});

describe('tester-task-026: пароль не встречается нигде', () => {
  it('ни в выводе команды, ни в параметрах запросов к базе, ни в журнале сервера при входе', async () => {
    const email = newEmail();
    const queriesBefore = database.queries.length;

    const result = await run(['--email', email], { stdin: PASSWORD });
    const commandQueries = database.queries.slice(queriesBefore);

    expect(result.code).toBe(0);
    expect(result.output).not.toContain(PASSWORD);
    expect(JSON.stringify(commandQueries)).not.toContain(PASSWORD);

    const logs = captureLogs();
    const app = buildApp({
      logLevel: 'trace',
      logStream: logs.stream,
      cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Тест', mailer: new MemoryMailer() },
    });
    opened.push(app);
    expect((await login(app, email, PASSWORD)).statusCode).toBe(200);
    expect(logs.text()).not.toContain(PASSWORD);
  });
});

describe('tester-task-026: созданный пользователь входит в кабинет', () => {
  it('вход через /api/auth/login, /api/me показывает его почту и его аккаунт (владелец)', async () => {
    const email = newEmail();
    expect((await run(['--email', email], { env: { CREATE_USER_PASSWORD: PASSWORD } })).code).toBe(
      0,
    );
    const app = buildApp({
      cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Тест', mailer: new MemoryMailer() },
    });
    opened.push(app);

    const response = await login(app, email, PASSWORD);
    expect(response.statusCode).toBe(200);
    const me = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { cookie: sessionCookie(response) },
    });

    expect(me.statusCode).toBe(200);
    const body = meResponseSchema.parse(me.json());
    expect(body.user.email).toBe(email);
    expect(body.accounts).toHaveLength(1);
    expect(body.accounts[0]?.role).toBe('owner');
    expect(body.currentAccount?.accountId).toBe(body.accounts[0]?.accountId);
  });

  it('неверный пароль: 401, сессии нет', async () => {
    const email = newEmail();
    await run(['--email', email], { env: { CREATE_USER_PASSWORD: PASSWORD } });
    const app = buildApp({
      cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Тест', mailer: new MemoryMailer() },
    });
    opened.push(app);

    const response = await login(app, email, `${PASSWORD}x`);

    expect(response.statusCode).toBe(401);
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it('два пользователя командой: у каждого свой аккаунт, чужого не видно', async () => {
    const first = newEmail();
    const second = newEmail();
    await run(['--email', first], { env: { CREATE_USER_PASSWORD: PASSWORD } });
    await run(['--email', second], { env: { CREATE_USER_PASSWORD: PASSWORD } });
    const app = buildApp({
      cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Тест', mailer: new MemoryMailer() },
    });
    opened.push(app);

    const accountOf = async (email: string) => {
      const cookie = sessionCookie(await login(app, email, PASSWORD));
      const me = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });
      return meResponseSchema.parse(me.json()).accounts.map((account) => account.accountId);
    };
    const firstAccounts = await accountOf(first);
    const secondAccounts = await accountOf(second);

    expect(firstAccounts).toHaveLength(1);
    expect(secondAccounts).toHaveLength(1);
    expect(firstAccounts[0]).not.toBe(secondAccounts[0]);
  });
});

// ---------- точка входа отдельным процессом ----------

const entryFile = fileURLToPath(new URL('../src/create-user.ts', import.meta.url));
const PROCESS_LIMIT = 60_000;
// Закрытый локальный порт: соединение с базой не установится, в сеть запрос не уходит.
const UNREACHABLE_DB = 'postgres://saas_app:db-pass-026@127.0.0.1:1/saas';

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

describe.concurrent('tester-task-026: create-user.ts отдельным процессом', () => {
  it(
    '--password в аргументах: код 2, пароль нет ни в stdout, ни в stderr',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runEntry(['--email', 'p1@example.test', '--password', PASSWORD], {
        DATABASE_URL: UNREACHABLE_DB,
      });

      expect(result.code).toBe(2);
      expect(result.stdout + result.stderr).not.toContain(PASSWORD);
      expect(result.stderr).toMatch(/Неверные аргументы/);
    },
  );

  it(
    'пароль лишним аргументом: код 2, не напечатан',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runEntry(['--email', 'p2@example.test', PASSWORD], {
        DATABASE_URL: UNREACHABLE_DB,
      });

      expect(result.code).toBe(2);
      expect(result.stdout + result.stderr).not.toContain(PASSWORD);
    },
  );

  it(
    'нет DATABASE_URL: код 2, понятная ошибка с именем переменной, пароль из аргумента не напечатан',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runEntry(['--email', 'p3@example.test', '--password', PASSWORD], {});

      expect(result.code).toBe(2);
      expect(result.stderr).toContain('DATABASE_URL');
      expect(result.stdout + result.stderr).not.toContain(PASSWORD);
    },
  );

  it(
    'пароль из stdin, база недоступна: код 1, короткое сообщение, ни пароля, ни пароля базы в выводе',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runEntry(
        ['--email', 'p4@example.test'],
        { DATABASE_URL: UNREACHABLE_DB },
        `${PASSWORD}\n`,
      );

      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/Пользователь не создан/);
      const all = result.stdout + result.stderr;
      expect(all).not.toContain(PASSWORD);
      expect(all).not.toContain('db-pass-026');
    },
  );

  it(
    'пароль из CREATE_USER_PASSWORD, база недоступна: код 1, пароль не напечатан',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runEntry(['--email', 'p5@example.test'], {
        DATABASE_URL: UNREACHABLE_DB,
        CREATE_USER_PASSWORD: PASSWORD,
      });

      expect(result.code).toBe(1);
      expect(result.stdout + result.stderr).not.toContain(PASSWORD);
    },
  );

  it(
    'слабый пароль из stdin: код 1 до обращения к базе, пароль не напечатан',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runEntry(
        ['--email', 'p6@example.test'],
        { DATABASE_URL: UNREACHABLE_DB },
        'слабый9\n',
      );

      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/Пароль не подходит/);
      expect(result.stdout + result.stderr).not.toContain('слабый9');
    },
  );

  it(
    'вывод для человека идёт в stderr, stdout пуст',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runEntry(['--email', 'не-почта'], {
        DATABASE_URL: UNREACHABLE_DB,
        CREATE_USER_PASSWORD: PASSWORD,
      });

      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toMatch(/Неверный адрес почты/);
    },
  );
});
