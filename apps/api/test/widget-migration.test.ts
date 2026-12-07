import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { z } from 'zod';

// TASK-022: миграция 0005 заполняет указатель site_keys для сайтов, созданных до неё,
// и оставляет FORCE ROW LEVEL SECURITY на sites включённым.

const rolesSqlPath = fileURLToPath(new URL('../db-init/roles.sql', import.meta.url));
const migrationsFolder = fileURLToPath(new URL('../src/db/migrations', import.meta.url));

// looseObject: остальные поля журнала (when, version и др.) сохраняются как есть.
const journalSchema = z.looseObject({
  entries: z.array(z.looseObject({ tag: z.string() })).min(1),
});

const folders: string[] = [];

afterAll(() => {
  for (const folder of folders) {
    rmSync(folder, { recursive: true, force: true });
  }
});

// Копия папки миграций, где в журнале только миграции до TASK-022.
function migrationsBeforeTask022(): string {
  const folder = mkdtempSync(join(tmpdir(), 'saas-migrations-'));
  folders.push(folder);
  cpSync(migrationsFolder, folder, { recursive: true });
  const journalPath = join(folder, 'meta', '_journal.json');
  const journal: unknown = JSON.parse(readFileSync(journalPath, 'utf8'));
  const parsed = journalSchema.parse(journal);
  const last = parsed.entries.findIndex((entry) => entry.tag === '0003_sites_grants');
  expect(last).toBeGreaterThan(0);
  writeFileSync(
    journalPath,
    JSON.stringify({ ...parsed, entries: parsed.entries.slice(0, last + 1) }),
  );
  return folder;
}

describe('миграция указателя ключей сайта', () => {
  it('сайт, созданный до миграции, получает указатель; FORCE на sites остаётся', async () => {
    const client = await PGlite.create();
    const db = drizzle({ client });
    try {
      await client.exec(readFileSync(rolesSqlPath, 'utf8'));
      await db.execute(sql`set role saas_owner`);
      await migrate(db, { migrationsFolder: migrationsBeforeTask022() });
      await db.execute(sql`reset role`);

      const accountId = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d';
      const siteId = '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e';
      const siteKey = 'K'.repeat(24);
      await db.execute(sql`insert into accounts (id, name) values (${accountId}, 'A')`);
      await db.execute(sql`insert into sites (id, account_id, domain, site_key)
        values (${siteId}, ${accountId}, 'old.ru', ${siteKey})`);

      await db.execute(sql`set role saas_owner`);
      await migrate(db, { migrationsFolder });
      await db.execute(sql`reset role`);

      const keys = await db.execute(
        sql`select site_key, account_id, site_id from site_keys order by site_key`,
      );
      expect(keys.rows).toEqual([{ site_key: siteKey, account_id: accountId, site_id: siteId }]);
      const force = await db.execute(
        sql`select relforcerowsecurity as force from pg_class where relname = 'sites'`,
      );
      expect(force.rows).toEqual([{ force: true }]);
    } finally {
      await client.close();
    }
  }, 60_000);
});
