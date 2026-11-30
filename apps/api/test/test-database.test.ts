import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { createTestDatabase, type TestDatabase } from './helpers/test-database.ts';
import { probeMigrationsFolder } from './db-probe/migrations-folder.ts';

// Помощник для тестов с базой (TASK-012): чистая база PGlite в памяти, миграции применены.
describe('createTestDatabase', () => {
  // Две базы на весь файл: создание базы занимает секунды, лишних не открываем.
  let first: TestDatabase;
  let second: TestDatabase;

  beforeAll(async () => {
    first = await createTestDatabase(probeMigrationsFolder);
    second = await createTestDatabase(probeMigrationsFolder);
  });

  afterAll(async () => {
    await first.close();
    await second.close();
  });

  it('применяет миграции: пробные таблицы созданы', async () => {
    const result = await first.db.execute<{ name: string | null }>(
      sql`select to_regclass('public.probe_notes')::text as name`,
    );

    expect(result.rows[0]?.name).toBe('probe_notes');
  });

  it('каждый вызов даёт отдельную пустую базу', async () => {
    await first.db.execute(
      sql`insert into probe_notes (account_id, text) values (gen_random_uuid(), 'только в первой')`,
    );

    const inSecond = await second.db.execute<{ count: number }>(
      sql`select count(*)::int as count from probe_notes`,
    );

    expect(inSecond.rows[0]?.count).toBe(0);
  });

  it('close закрывает базу', async () => {
    const database = await createTestDatabase(probeMigrationsFolder);

    await database.close();

    expect(database.client.closed).toBe(true);
  });

  describe('миграция упала', () => {
    // Базы, которые помощник открыл внутри вызова: снаружи их не видно, ловим через PGlite.create.
    const opened: PGlite[] = [];
    let workFolder: string;

    beforeAll(async () => {
      const originalCreate = PGlite.create.bind(PGlite);
      vi.spyOn(PGlite, 'create').mockImplementation(async (...args) => {
        const client = await originalCreate(...args);
        opened.push(client);
        return client;
      });
      workFolder = await mkdtemp(join(tmpdir(), 'task-012-broken-migrations-'));
    });

    afterAll(async () => {
      vi.restoreAllMocks();
      await rm(workFolder, { recursive: true, force: true });
      // Страховка: если помощник базу не закрыл, тест упадёт, но процесс не повиснет.
      await Promise.all(opened.filter((client) => !client.closed).map((client) => client.close()));
    });

    it('с ошибкой в SQL: ошибка доходит до теста, база закрыта', async () => {
      const folder = join(workFolder, 'bad-sql');
      await mkdir(join(folder, 'meta'), { recursive: true });
      await writeFile(
        join(folder, 'meta', '_journal.json'),
        JSON.stringify({
          version: '7',
          dialect: 'postgresql',
          entries: [{ idx: 0, version: '7', when: 1, tag: '0000_broken', breakpoints: true }],
        }),
      );
      await writeFile(join(folder, '0000_broken.sql'), 'CREATE TABLE broken (;');
      opened.length = 0;

      await expect(createTestDatabase(folder)).rejects.toThrow();

      expect(opened.length).toBeGreaterThan(0);
      expect(opened.every((client) => client.closed)).toBe(true);
    });

    it('без папки миграций: ошибка доходит до теста, база закрыта', async () => {
      opened.length = 0;

      await expect(createTestDatabase(join(workFolder, 'missing'))).rejects.toThrow();

      expect(opened.length).toBeGreaterThan(0);
      expect(opened.every((client) => client.closed)).toBe(true);
    });
  });
});
