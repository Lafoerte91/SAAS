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

// TASK-033: миграция 0014 ставит ссылку на бота у событий, записанных до неё, удаляет
// события ботов, удалённых раньше, не трогает события других источников и оставляет
// FORCE ROW LEVEL SECURITY включённым.

const rolesSqlPath = fileURLToPath(new URL('../db-init/roles.sql', import.meta.url));
const migrationsFolder = fileURLToPath(new URL('../src/db/migrations', import.meta.url));

const journalSchema = z.looseObject({
  entries: z.array(z.looseObject({ tag: z.string() })).min(1),
});

const folders: string[] = [];

afterAll(() => {
  for (const folder of folders) {
    rmSync(folder, { recursive: true, force: true });
  }
});

// Копия папки миграций, где в журнале только миграции до TASK-033.
function migrationsBeforeTask033(): string {
  const folder = mkdtempSync(join(tmpdir(), 'saas-migrations-'));
  folders.push(folder);
  cpSync(migrationsFolder, folder, { recursive: true });
  const journalPath = join(folder, 'meta', '_journal.json');
  const parsed = journalSchema.parse(JSON.parse(readFileSync(journalPath, 'utf8')));
  const last = parsed.entries.findIndex((entry) => entry.tag === '0012_privacy_consent');
  expect(last).toBeGreaterThan(0);
  writeFileSync(
    journalPath,
    JSON.stringify({ ...parsed, entries: parsed.entries.slice(0, last + 1) }),
  );
  return folder;
}

describe('миграция ссылки событий на бота', () => {
  it('событие бота получает ссылку, событие удалённого бота удаляется, CRM не трогается', async () => {
    const client = await PGlite.create();
    const db = drizzle({ client });
    try {
      await client.exec(readFileSync(rolesSqlPath, 'utf8'));
      await db.execute(sql`set role saas_owner`);
      await migrate(db, { migrationsFolder: migrationsBeforeTask033() });
      await db.execute(sql`reset role`);

      const accountId = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d';
      const botId = '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e';
      const goneBotId = '2f2f2f2f-2f2f-4f2f-8f2f-2f2f2f2f2f2f';
      const crmId = '3a3a3a3a-3a3a-4a3a-8a3a-3a3a3a3a3a3a';
      await db.execute(sql`insert into accounts (id, name) values (${accountId}, 'A')`);
      await db.execute(sql`insert into client_bots (id, account_id, platform, messenger_bot_id,
          username, token_encrypted, webhook_secret_hash, status, welcome_text)
        values (${botId}, ${accountId}, 'telegram', '123', 'old_bot', 'v1.x', 'h', 'active', 'Привет')`);
      await db.execute(sql`insert into platform_updates (account_id, source, bot_id, update_id, payload)
        values (${accountId}, 'telegram', ${botId}, 1, '{}'),
               (${accountId}, 'telegram', ${goneBotId}, 2, '{}'),
               (${accountId}, 'bitrix24', ${crmId}, 3, '{}')`);

      await db.execute(sql`set role saas_owner`);
      await migrate(db, { migrationsFolder });
      await db.execute(sql`reset role`);

      const updates = await db.execute(
        sql`select update_id, client_bot_id from platform_updates order by update_id`,
      );
      expect(updates.rows).toEqual([
        { update_id: 1, client_bot_id: botId },
        { update_id: 3, client_bot_id: null },
      ]);
      const force = await db.execute(sql`select relname as name, relforcerowsecurity as force
        from pg_class where relname in ('platform_updates', 'client_bots', 'bot_deletions')
        order by relname`);
      expect(force.rows).toEqual([
        { name: 'bot_deletions', force: true },
        { name: 'client_bots', force: true },
        { name: 'platform_updates', force: true },
      ]);
    } finally {
      await client.close();
    }
  }, 60_000);
});
