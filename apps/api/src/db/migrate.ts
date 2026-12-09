import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client } from 'pg';
import type { DatabaseSettings } from '../config.ts';

// Шаги команды migrate (TASK-026): npm run migrate --workspace @saas/api
// (точка входа run-migrate.ts).
// Выполняется ролью-владельцем saas_owner (адрес в MIGRATION_DATABASE_URL), отдельно от сервера:
// сервер миграций не выполняет и входит в базу только ролью saas_app.
// Шаги по порядку, сбой шага останавливает команду (код выхода 1):
//   1. Миграции продукта из src/db/migrations (Drizzle). Все ещё не применённые миграции
//      Drizzle 0.45 применяет ОДНОЙ транзакцией вместе с журналом (PgDialect.migrate в
//      node_modules/drizzle-orm/pg-core/dialect.js): сбой посередине откатывает весь запуск,
//      таблица не останется, например, без FORCE ROW LEVEL SECURITY (тест migrations-atomic).
//   2. Схема очереди pgboss: официальная команда `pg-boss migrate` из установленного пакета.
//      На пустой базе она создаёт схему, на старой версии обновляет. Почему команда, а не
//      библиотека: команда сама строит индексы после обновления (CONCURRENTLY, вне транзакции);
//      библиотека поручает это фоновому процессу, а у приложения его нет (migrate: false).
//   3. Права saas_app на очередь: файл db-init/queue-grants.sql.
// Повторный запуск безопасен: применённые миграции пропускаются, права выдаются заново.

export const productMigrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));
export const queueGrantsFile = fileURLToPath(
  new URL('../../db-init/queue-grants.sql', import.meta.url),
);
// У пакета pg-boss нет поля exports, поэтому файл команды находится по обычному пути пакета.
export const pgBossCliFile = fileURLToPath(import.meta.resolve('pg-boss/dist/cli.js'));

export type MigrationStep = { name: string; run: () => Promise<void> };

export async function runSteps(
  steps: MigrationStep[],
  print: (line: string) => void,
): Promise<void> {
  for (const [index, step] of steps.entries()) {
    print(`Шаг ${index + 1} из ${steps.length}: ${step.name}`);
    await step.run();
  }
}

export function migrationSteps(owner: DatabaseSettings): MigrationStep[] {
  return [
    { name: 'миграции продукта (Drizzle)', run: () => applyProductMigrations(owner) },
    { name: 'схема очереди (pg-boss migrate)', run: () => runPgBossMigrate(owner) },
    {
      name: 'права saas_app на очередь (queue-grants.sql)',
      run: () => applyQueueGrants(owner),
    },
  ];
}

// Одно соединение на шаг: пул не нужен. Пароль отдельным полем, не строкой адреса
// (почему: config.ts, DatabaseSettings).
async function withClient(
  owner: DatabaseSettings,
  work: (client: Client) => Promise<void>,
): Promise<void> {
  const client = new Client({
    host: owner.host,
    port: owner.port,
    user: owner.user,
    database: owner.database,
    password: owner.password.reveal(),
  });
  await client.connect();
  try {
    await work(client);
  } finally {
    await client.end();
  }
}

function applyProductMigrations(owner: DatabaseSettings): Promise<void> {
  return withClient(owner, (client) =>
    migrate(drizzle({ client }), { migrationsFolder: productMigrationsFolder }),
  );
}

// Файл прав из репозитория, без данных извне. Весь файл одним запросом: PostgreSQL выполняет
// запрос из нескольких команд одной транзакцией, поэтому права не выдадутся наполовину.
function applyQueueGrants(owner: DatabaseSettings): Promise<void> {
  return withClient(owner, async (client) => {
    const grants = await readFile(queueGrantsFile, 'utf8');
    await client.query(grants);
  });
}

// Переменные для команды pg-boss: подключение владельца и только PATH из окружения.
// Пароль в переменной, а не в аргументе: аргументы процесса видны всем на сервере (ps).
export function pgBossEnvironment(
  owner: DatabaseSettings,
  env: Record<string, string | undefined>,
): Record<string, string> {
  return {
    ...(env['PATH'] !== undefined ? { PATH: env['PATH'] } : {}),
    PGBOSS_HOST: owner.host,
    PGBOSS_PORT: String(owner.port),
    PGBOSS_USER: owner.user,
    PGBOSS_DATABASE: owner.database,
    PGBOSS_PASSWORD: owner.password.reveal(),
    PGBOSS_SCHEMA: 'pgboss',
  };
}

function runPgBossMigrate(owner: DatabaseSettings): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [pgBossCliFile, 'migrate'], {
      env: pgBossEnvironment(owner, process.env),
      // Папка без pgboss.json: команда не подхватит чужой файл настроек.
      cwd: fileURLToPath(new URL('.', import.meta.url)),
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`pg-boss migrate завершилась с кодом ${code}`));
      }
    });
  });
}
