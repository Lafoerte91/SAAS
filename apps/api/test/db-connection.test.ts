import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { DatabaseNotConnectedError } from '../src/db/access.ts';
import { connectServerDatabase } from '../src/db/connection.ts';
import { withAccount, withoutAccount } from '../src/db/index.ts';
import { Secret } from '../src/secret.ts';
import { captureLogs } from './helpers/log-capture.ts';

// TASK-014: подключение сервера через драйвер pg (Т-15). Настоящего PostgreSQL на машине
// разработки нет (В-15), поэтому здесь проверяется только то, что видно без сервера:
// пароль не попадает в текст ошибки подключения и в журнал, путь к данным один и тот же.
// Подключение идёт на закрытый порт этой машины (127.0.0.1:1): соединение сразу отклоняется,
// своих портов тест не открывает.

const PASSWORD = 'Pw-CONNECT-SECRET-91c2';
const settings = {
  host: '127.0.0.1',
  port: 1,
  user: 'saas_app',
  database: 'saas',
  password: new Secret(PASSWORD),
};

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (rejected: unknown) => rejected,
  );
}

describe('подключение сервера к базе (драйвер pg)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('до подключения withAccount и withoutAccount отвечают понятной ошибкой', async () => {
    const error = await rejectionOf(withoutAccount((tx) => tx.execute(sql`select 1`)));
    const withAccountError = await rejectionOf(
      withAccount('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', (tx) => tx.execute(sql`select 1`)),
    );

    expect(error).toBeInstanceOf(DatabaseNotConnectedError);
    expect(withAccountError).toBeInstanceOf(DatabaseNotConnectedError);
  });

  it('ошибка подключения: пароля нет ни в тексте, ни в полях, ни в журнале', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    const connection = connectServerDatabase(settings, (poolError) => {
      app?.log.error({ err: poolError }, 'сбой соединения с базой');
    });

    const error = await rejectionOf(withoutAccount((tx) => tx.execute(sql`select 1`)));
    app.log.error({ err: error }, 'запрос к базе не выполнен');
    await connection.close();

    expect(error).toBeInstanceOf(Error);
    const views = [
      String(error),
      JSON.stringify(error),
      inspect(error, { depth: 10, showHidden: true }),
      logs.text(),
    ];
    for (const view of views) {
      expect(view).not.toContain(PASSWORD);
    }
    // Запись в журнал действительно была: иначе проверка журнала ничего не доказывает.
    expect(logs.text()).toContain('запрос к базе не выполнен');
  });

  it('после close путь к данным снова закрыт', async () => {
    const connection = connectServerDatabase(settings, () => {});
    await connection.close();

    const error = await rejectionOf(withoutAccount((tx) => tx.execute(sql`select 1`)));

    expect(error).toBeInstanceOf(DatabaseNotConnectedError);
  });
});
