import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { inject } from 'vitest';
import { installTransactionRunner, type TransactionRunner } from '../../src/db/access.ts';

// База продукта для одного тестового файла (TASK-014): PGlite в памяти, открытая из снимка,
// который собирает database-snapshot.setup.ts (роли из файла инициализации боевого сервера,
// миграции продукта от имени владельца saas_owner). Пробные таблицы TASK-012 сюда не входят.
// После создания withAccount и withoutAccount из src/db работают с этой базой под ролью saas_app.

// Запрос, который прошёл через путь приложения (withAccount / withoutAccount).
export type LoggedQuery = { sql: string; params: unknown[] };

export type ProductTestDatabase = {
  // Подключение суперпользователя postgres: для подготовки данных и проверки результата.
  // Суперпользователь обходит RLS, поэтому в тестах изоляции им только кладут и проверяют строки.
  db: PgliteDatabase;
  client: PGlite;
  // Запросы приложения по порядку: по ним тест проверяет, что и в каком порядке выполнилось.
  queries: LoggedQuery[];
  close(): Promise<void>;
};

export async function createProductTestDatabase(): Promise<ProductTestDatabase> {
  const snapshot = readFileSync(inject('productDatabaseSnapshot'));
  const client = await PGlite.create({ loadDataDir: new Blob([snapshot]) });
  const db = drizzle({ client });
  const queries: LoggedQuery[] = [];
  // Отдельный экземпляр Drizzle для пути приложения: его запросы пишутся в queries.
  const appDb = drizzle({
    client,
    logger: { logQuery: (query, params) => queries.push({ sql: query, params }) },
  });

  // ТОЛЬКО ДЛЯ ТЕСТОВ. В PGlite одна роль postgres (суперпользователь), войти ролью
  // приложения нельзя, поэтому каждая транзакция приложения начинается с SET LOCAL ROLE saas_app.
  // На сервере так делать нельзя: из роли, включённой через SET ROLE, можно выйти командой
  // RESET ROLE и снова стать тем, кто вошёл (docs/security/TASK-012.md, Н-2). На сервере
  // приложение входит в базу ролью saas_app (LOGIN), SET ROLE в коде сервера нет.
  const runAsApp: TransactionRunner = (work) =>
    appDb.transaction(async (tx) => {
      await tx.execute(sql`set local role saas_app`);
      return work(tx);
    });
  const uninstall = installTransactionRunner(runAsApp);

  return {
    db,
    client,
    queries,
    close: async () => {
      uninstall();
      await client.close();
    },
  };
}
