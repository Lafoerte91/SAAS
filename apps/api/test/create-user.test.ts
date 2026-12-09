import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { runCreateUser, type CreateUserIo } from '../src/create-user-command.ts';
import { memberships, userAccounts, users } from '../src/db/index.ts';
import { verifyPassword } from '../src/modules/auth/password.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-026: первый пользователь создаётся командой, пока сервис писем не подключён (В-7):
// без письма регистрация через сайт не завершится. Пароль из переменной окружения
// CREATE_USER_PASSWORD или из стандартного ввода, никогда из аргументов, и не печатается.
// База PGlite, приложение работает ролью saas_app (помощник createProductTestDatabase).

const PASSWORD = 'очень-надёжный-пароль-42';

let database: ProductTestDatabase;

beforeAll(async () => {
  database = await createProductTestDatabase();
}, 120_000);

afterAll(async () => {
  await database.close();
});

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

async function findUser(email: string) {
  const [row] = await database.db.select().from(users).where(eq(users.email, email));
  return row;
}

describe('npm run create-user', () => {
  it('пароль из CREATE_USER_PASSWORD: подтверждённый пользователь, аккаунт, он владелец', async () => {
    const result = await run(['--email', ' Owner@Example.test '], {
      env: { CREATE_USER_PASSWORD: PASSWORD },
    });

    expect(result.code).toBe(0);
    expect(result.stdinReads).toBe(0);
    const user = await findUser('owner@example.test');
    expect(user?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(await verifyPassword(user?.passwordHash, PASSWORD)).toBe(true);

    const [membership] = await database.db
      .select()
      .from(memberships)
      .where(eq(memberships.userId, user?.id ?? ''));
    expect(membership?.role).toBe('owner');
    const pointers = await database.db
      .select()
      .from(userAccounts)
      .where(eq(userAccounts.userId, user?.id ?? ''));
    expect(pointers).toHaveLength(1);
  });

  it('без переменной пароль читается из стандартного ввода', async () => {
    const result = await run(['--email', 'stdin@example.test'], { stdin: PASSWORD });

    expect(result.code).toBe(0);
    expect(result.stdinReads).toBe(1);
    const user = await findUser('stdin@example.test');
    expect(await verifyPassword(user?.passwordHash, PASSWORD)).toBe(true);
  });

  it('пароль не печатается, в базе только хеш argon2id', async () => {
    const result = await run(['--email', 'quiet@example.test'], {
      env: { CREATE_USER_PASSWORD: PASSWORD },
    });

    expect(result.output).not.toContain(PASSWORD);
    expect(result.output).toContain('quiet@example.test');
    const user = await findUser('quiet@example.test');
    expect(user?.passwordHash).toMatch(/^\$argon2id\$/);
    expect(user?.passwordHash).not.toContain(PASSWORD);
  });

  it('пароль в аргументах не принимается: ошибка, пользователя нет, пароль не напечатан', async () => {
    const result = await run(['--email', 'argv@example.test', '--password', PASSWORD], {
      env: { CREATE_USER_PASSWORD: PASSWORD },
    });

    expect(result.code).not.toBe(0);
    expect(result.output).not.toContain(PASSWORD);
    expect(await findUser('argv@example.test')).toBeUndefined();
  });

  it('лишний аргумент без имени (пароль после почты): ошибка, пароль не напечатан', async () => {
    const result = await run(['--email', 'extra@example.test', PASSWORD]);

    expect(result.code).not.toBe(0);
    expect(result.output).not.toContain(PASSWORD);
    expect(await findUser('extra@example.test')).toBeUndefined();
  });

  it('короткий пароль: ошибка, пользователя нет', async () => {
    const result = await run(['--email', 'short@example.test'], {
      env: { CREATE_USER_PASSWORD: 'short' },
    });

    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/10/);
    expect(await findUser('short@example.test')).toBeUndefined();
  });

  it('нет --email или почта неверная: ошибка', async () => {
    const env = { CREATE_USER_PASSWORD: PASSWORD };
    expect((await run([], { env })).code).not.toBe(0);
    expect((await run(['--email', 'не-почта'], { env })).code).not.toBe(0);
  });

  it('почта уже занята: ошибка, второй пользователь и аккаунт не создаются', async () => {
    const env = { CREATE_USER_PASSWORD: PASSWORD };
    expect((await run(['--email', 'twice@example.test'], { env })).code).toBe(0);
    const user = await findUser('twice@example.test');

    const again = await run(['--email', 'TWICE@example.test'], { env });

    expect(again.code).not.toBe(0);
    expect(again.output).toMatch(/уже есть/);
    const pointers = await database.db
      .select()
      .from(userAccounts)
      .where(eq(userAccounts.userId, user?.id ?? ''));
    expect(pointers).toHaveLength(1);
  });
});
