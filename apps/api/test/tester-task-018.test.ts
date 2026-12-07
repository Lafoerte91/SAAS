import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import type { FastifyInstance } from 'fastify';
import { DrizzleQueryError } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { accounts, withAccount, type Transaction } from '../src/db/index.ts';
import { TransactionInternalsError } from '../src/db/access.ts';
import { buildApp } from '../src/app.ts';
import { captureLogs } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// tester: TASK-018, граничные случаи к находкам Н-1…Н-4 (docs/security/TASK-016.md).

const accountA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

// Ошибка, которую бросило действие (синхронно или отказом обещания); null, если не бросило.
async function errorOf(action: () => unknown): Promise<unknown> {
  try {
    await action();
    return null;
  } catch (error) {
    return error;
  }
}

describe('tester: Н-1, Н-2 охрана транзакции', () => {
  let database: ProductTestDatabase;

  beforeAll(async () => {
    database = await createProductTestDatabase();
    await database.db.insert(accounts).values({ id: accountA, name: 'Аккаунт A' });
  });

  afterAll(async () => {
    await database.close();
  });

  type Internals = { session: object };

  // Н-1: путь из отчёта security. Подменённый execute получил бы сырую транзакцию в this,
  // когда runTransaction после работы вызывает tx.execute(select 1) на настоящем объекте.
  it('tester: подмена прототипа tx своим execute (путь из отчёта) бросает, подмена не вызывается', async () => {
    let hijackCalled = false;

    const error = await withAccount(accountA, async (tx) =>
      errorOf(() => {
        const proto: object = Object.getPrototypeOf(tx) as object;
        Object.setPrototypeOf(
          tx,
          Object.create(proto, {
            execute: {
              value(): never {
                hijackCalled = true;
                throw new Error('подменённый execute');
              },
            },
          }),
        );
      }),
    );

    expect(error).toBeInstanceOf(TransactionInternalsError);
    // После работы runTransaction выполнил свой select 1: подмена не сработала.
    expect(hijackCalled).toBe(false);
  });

  it.each([
    ['Reflect.setPrototypeOf(tx, {})', (tx: Transaction) => Reflect.setPrototypeOf(tx, {})],
    ['Reflect.preventExtensions(tx)', (tx: Transaction) => Reflect.preventExtensions(tx)],
    ['Object.freeze(tx)', (tx: Transaction) => Object.freeze(tx)],
    ['Object.seal(tx)', (tx: Transaction) => Object.seal(tx)],
    [
      'Object.freeze(session)',
      (tx: Transaction) => Object.freeze((tx as unknown as Internals).session),
    ],
  ])('tester: внутри работы %s: TransactionInternalsError', async (_name, action) => {
    const error = await withAccount(accountA, async (tx) => errorOf(() => action(tx)));

    expect(error).toBeInstanceOf(TransactionInternalsError);
  });

  // До Н-1 Object.freeze(tx) успевал сделать настоящий объект нерасширяемым, а потом бросал.
  it('tester: после неудачных freeze и setPrototypeOf транзакция цела, запросы в работе идут', async () => {
    const result = await withAccount(accountA, async (tx) => {
      await errorOf(() => Object.freeze(tx));
      await errorOf(() => Object.setPrototypeOf(tx, {}));
      const rows = await tx.select({ name: accounts.name }).from(accounts);
      return { extensible: Object.isExtensible(tx), rows };
    });

    expect(result.extensible).toBe(true);
    expect(result.rows).toEqual([{ name: 'Аккаунт A' }]);
  });

  it('tester: после попытки Object.setPrototypeOf(tx, {}) следующая работа идёт обычно (откат не сломан)', async () => {
    await withAccount(accountA, async (tx) => {
      await errorOf(() => Object.setPrototypeOf(tx, {}));
    });

    const rows = await withAccount(accountA, (tx) =>
      tx.select({ name: accounts.name }).from(accounts),
    );

    expect(rows).toEqual([{ name: 'Аккаунт A' }]);
  });

  it('tester: сохранённый tx после конца работы: setPrototypeOf и preventExtensions бросают', async () => {
    let saved: Transaction | undefined;
    await withAccount(accountA, async (tx) => {
      saved = tx;
    });

    expect(() => Object.setPrototypeOf(saved, {})).toThrow();
    expect(() => Object.preventExtensions(saved)).toThrow();
  });

  // Н-2: метод transaction с прототипа session, вызванный на обёртке: this это обёртка,
  // а она не отдаёт client. Работа cb не запускается.
  it('tester: Object.getPrototypeOf(session).transaction.call(session, cb): бросает, cb не запускается', async () => {
    type SessionProto = { transaction(this: object, work: () => Promise<void>): Promise<void> };
    let started = false;

    const error = await withAccount(accountA, async (tx) =>
      errorOf(() => {
        const session = (tx as unknown as Internals).session;
        const proto = Object.getPrototypeOf(session) as SessionProto;
        return proto.transaction.call(session, async () => {
          started = true;
        });
      }),
    );

    expect(error).toBeInstanceOf(TransactionInternalsError);
    expect(started).toBe(false);
  });

  it('tester: Reflect.get(session, "transaction")(cb) внутри работы: TransactionInternalsError', async () => {
    let started = false;

    const error = await withAccount(accountA, async (tx) =>
      errorOf(() => {
        const session = (tx as unknown as Internals).session;
        const transaction = Reflect.get(session, 'transaction') as (
          work: () => Promise<void>,
        ) => Promise<void>;
        return transaction(async () => {
          started = true;
        });
      }),
    );

    expect(error).toBeInstanceOf(TransactionInternalsError);
    expect(started).toBe(false);
  });
});

describe('tester: Н-2, Н-4 правила ESLint', () => {
  const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const moduleFile = 'apps/api/src/modules/accounts/__lint_probe__.ts';
  const srcFile = 'apps/api/src/__lint_probe__.ts';
  let eslint: ESLint;

  beforeAll(async () => {
    eslint = new ESLint({ cwd: repoRoot });
    await eslint.lintText('export {};\n', { filePath: join(repoRoot, srcFile) });
  }, 120_000);

  async function messages(
    code: string,
    filePath: string,
  ): Promise<{ rule: string; text: string }[]> {
    const [result] = await eslint.lintText(code, { filePath: join(repoRoot, filePath) });
    return (result?.messages ?? []).map((message) => ({
      rule: message.ruleId ?? 'fatal',
      text: message.message,
    }));
  }

  it.each([
    'q?._prepare()',
    "q?.['_prepare']",
    'q._prepare.call(q)',
    '(q as { _prepare(): unknown })._prepare()',
  ])('tester: %s: запрещено (Н-2)', async (expression) => {
    const code =
      'declare const q: { _prepare(): unknown } | undefined;\n' +
      `export const p = ${expression};\n`;

    const rules = (await messages(code, moduleFile)).map((message) => message.rule);
    expect(rules).toContain('no-restricted-syntax');
  });

  // Шаблон ^(_?prepare|_)$ привязан к началу и концу: похожие имена не запрещены.
  it.each(['prepared', 'prepareInvoice', '_prepared', '__prepare', 'preparation'])(
    'tester: имя %s не попадает под запрет prepare',
    async (name) => {
      const code = `declare const q: { ${name}: number };\nexport const p = q.${name};\n`;

      expect(await messages(code, moduleFile)).toEqual([]);
    },
  );

  it.each([
    "import { type PgTransaction } from 'drizzle-orm/pg-core';\nexport type T = PgTransaction<never>;\n",
    "import type { PgTransaction as Full } from 'drizzle-orm/pg-core';\nexport type T = Full<never>;\n",
    "export type { PgSession } from 'drizzle-orm/pg-core';\n",
    "export { PgDatabase } from 'drizzle-orm/pg-core';\n",
  ])('tester: в модуле %s: запрещено с текстом Н-4', async (code) => {
    const found = await messages(code, moduleFile);

    expect(
      found.some(
        (message) => message.rule === 'no-restricted-imports' && message.text.includes('(Н-4)'),
      ),
    ).toBe(true);
  });

  // db/ сам строит транзакцию на этих типах: правило Н-4 только для модулей.
  it('tester: вне src/modules импорт PgTransaction не запрещён правилом Н-4', async () => {
    const code =
      "import type { PgTransaction } from 'drizzle-orm/pg-core';\nexport type T = PgTransaction<never>;\n";

    const found = await messages(code, srcFile);

    expect(found.some((message) => message.text.includes('(Н-4)'))).toBe(false);
  });
});

describe('tester: Н-3 cause функцией в журнале', () => {
  const secretEmail = 'anna-secret@example.test';
  const secretHash = '$argon2id$SECRET-HASH-VALUE';
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  function drizzleError(): DrizzleQueryError {
    const driver = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      constraint: 'users_email_unique',
      detail: `Key (email)=(${secretEmail}) already exists.`,
    });
    return new DrizzleQueryError(
      'insert into "users" ("email", "password_hash") values ($1, $2)',
      [secretEmail, secretHash],
      driver,
    );
  }

  function expectNoSecrets(text: string): void {
    expect(text).not.toContain(secretEmail);
    expect(text).not.toContain('SECRET-HASH-VALUE');
    expect(text).not.toContain('insert into');
    expect(text).not.toContain('duplicate key');
  }

  it('tester: cause-функция глубже в цепочке (cause обычной ошибки): секрета нет', () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    const inner = Object.assign(new Error('внутренняя'), { cause: () => drizzleError() });
    const outer = new Error('внешняя', { cause: inner });

    app.log.error({ err: outer }, 'сбой');

    expect(logs.lines).toHaveLength(1);
    expectNoSecrets(logs.text());
    expect(logs.text()).toContain('внешняя');
  });

  it('tester: cause-функция в errors у AggregateError: секрета нет', () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    const member = Object.assign(new Error('член'), { cause: () => drizzleError() });

    app.log.error({ err: new AggregateError([member], 'несколько') }, 'сбой');

    expectNoSecrets(logs.text());
    expect(logs.text()).toContain('несколько');
  });

  it('tester: cause-функция, которая сама бросает: запись не падает, строка в журнале есть', () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    const error = Object.assign(new Error('обёртка'), {
      cause: () => {
        throw drizzleError();
      },
    });

    expect(() => app?.log.error({ err: error }, 'сбой')).not.toThrow();
    expect(logs.lines).toHaveLength(1);
    expectNoSecrets(logs.text());
  });

  it('tester: маршрут бросил ошибку с cause-функцией: ответ 500, в журнале секрета нет', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    const error = Object.assign(new Error('обёртка'), { cause: () => drizzleError() });
    app.get('/boom', async () => {
      throw error;
    });

    const response = await app.inject({ method: 'GET', url: '/boom' });

    expect(response.statusCode).toBe(500);
    expectNoSecrets(response.body);
    expectNoSecrets(logs.text());
    expect(logs.text()).toContain('обёртка');
  });

  it('tester: запись в журнал не меняет саму ошибку (cause-функция остаётся у вызывающего)', () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    const cause = (): DrizzleQueryError => drizzleError();
    const error = Object.assign(new Error('обёртка'), { cause });

    app.log.error({ err: error }, 'сбой');

    expect(error.cause).toBe(cause);
  });
});
