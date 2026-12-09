import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inject } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';

// TASK-026 (из security TASK-022): сбой посередине миграции не должен оставить базу
// наполовину изменённой, например таблицу sites без FORCE ROW LEVEL SECURITY.
// Как применяет Drizzle 0.45 (node_modules/drizzle-orm/pg-core/dialect.js, PgDialect.migrate):
// все ещё не применённые миграции идут в ОДНОЙ транзакции вместе с записью в журнал
// drizzle.__drizzle_migrations. Сбой любой команды откатывает всё, что пошло в этот запуск.
// Код PgDialect.migrate общий для драйверов pglite и node-postgres (сервер), поэтому
// проверка на PGlite показывает то же поведение, что будет на сервере.

let folder: string;

type Migration = { tag: string; sql: string };

// Папка миграций в формате drizzle-kit: файлы .sql и журнал meta/_journal.json.
async function writeMigrations(name: string, migrations: Migration[]): Promise<string> {
  const dir = join(folder, name);
  await mkdir(join(dir, 'meta'), { recursive: true });
  const entries = migrations.map((migration, idx) => ({
    idx,
    version: '7',
    when: 1_700_000_000_000 + idx,
    tag: migration.tag,
    breakpoints: true,
  }));
  await writeFile(
    join(dir, 'meta', '_journal.json'),
    JSON.stringify({ version: '7', dialect: 'postgresql', entries }),
  );
  for (const migration of migrations) {
    await writeFile(join(dir, `${migration.tag}.sql`), migration.sql);
  }
  return dir;
}

const first: Migration = {
  tag: '0000_sites',
  sql: [
    'CREATE TABLE sites (id int);',
    'ALTER TABLE sites ENABLE ROW LEVEL SECURITY;',
    'ALTER TABLE sites FORCE ROW LEVEL SECURITY;',
  ].join('\n--> statement-breakpoint\n'),
};

// Вторая миграция снимает FORCE, а следующая её команда падает (деление на ноль).
const brokenSecond: Migration = {
  tag: '0001_broken',
  sql: [
    'ALTER TABLE sites NO FORCE ROW LEVEL SECURITY;',
    'CREATE TABLE half_done (id int);',
    'SELECT 1 / 0;',
  ].join('\n--> statement-breakpoint\n'),
};

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'migrations-atomic-'));
});

afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

async function openEmptyDatabase(): Promise<PGlite> {
  const snapshot = readFileSync(inject('emptyDatabaseSnapshot'));
  return PGlite.create({ loadDataDir: new Blob([snapshot]) });
}

async function forceRls(client: PGlite): Promise<boolean | undefined> {
  const result = await client.query<{ force: boolean }>(
    "select relforcerowsecurity as force from pg_class where relname = 'sites'",
  );
  return result.rows[0]?.force;
}

async function tableExists(client: PGlite, name: string): Promise<boolean> {
  const result = await client.query<{ found: string | null }>('select to_regclass($1) as found', [
    name,
  ]);
  return result.rows[0]?.found !== null;
}

async function journalSize(client: PGlite): Promise<number> {
  const result = await client.query<{ count: number }>(
    'select count(*)::int as count from drizzle.__drizzle_migrations',
  );
  return result.rows[0]?.count ?? -1;
}

describe('миграции Drizzle: сбой посередине откатывает весь запуск', () => {
  it('упала вторая миграция: FORCE на месте, её таблицы нет, в журнале только первая', async () => {
    const client = await openEmptyDatabase();
    try {
      const db = drizzle({ client });
      await migrate(db, { migrationsFolder: await writeMigrations('step1', [first]) });
      expect(await forceRls(client)).toBe(true);

      const both = await writeMigrations('step2', [first, brokenSecond]);
      await expect(migrate(db, { migrationsFolder: both })).rejects.toThrow();

      expect(await forceRls(client)).toBe(true);
      expect(await tableExists(client, 'half_done')).toBe(false);
      expect(await journalSize(client)).toBe(1);
    } finally {
      await client.close();
    }
  });

  it('новая база, сбой во второй миграции: не остаётся и первой (один запуск, одна транзакция)', async () => {
    const client = await openEmptyDatabase();
    try {
      const db = drizzle({ client });
      const both = await writeMigrations('fresh', [first, brokenSecond]);

      await expect(migrate(db, { migrationsFolder: both })).rejects.toThrow();

      expect(await tableExists(client, 'sites')).toBe(false);
      expect(await journalSize(client)).toBe(0);
    } finally {
      await client.close();
    }
  });
});
