import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDatabase, type TestDatabase } from './helpers/test-database.ts';
import { probeMigrationsFolder } from './db-probe/migrations-folder.ts';
import { probeNotes, probePlatformUpdates } from './db-probe/schema.ts';

// TASK-012: Drizzle поверх PGlite на пробных таблицах (не продукт).
describe('Drizzle на PGlite', () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await createTestDatabase(probeMigrationsFolder);
  });

  afterAll(async () => {
    await database.close();
  });

  it('вставляет и выбирает строки, значения уходят параметрами', async () => {
    const accountId = '11111111-1111-4111-8111-111111111111';
    // Кавычка и точка с запятой в тексте: при склейке строк запрос бы сломался.
    const tricky = "O'Reilly'); drop table probe_notes; --";

    await database.db.insert(probeNotes).values({ accountId, text: tricky });
    const rows = await database.db
      .select({ text: probeNotes.text })
      .from(probeNotes)
      .where(eq(probeNotes.accountId, accountId));

    expect(rows).toEqual([{ text: tricky }]);
  });

  it('запрос Drizzle собирается с параметрами, а не склейкой строк', () => {
    const query = database.db
      .select()
      .from(probeNotes)
      .where(eq(probeNotes.accountId, '22222222-2222-4222-8222-222222222222'))
      .toSQL();

    expect(query.sql).toContain('$1');
    expect(query.sql).not.toContain('22222222');
    expect(query.params).toEqual(['22222222-2222-4222-8222-222222222222']);
  });

  it('ON CONFLICT DO NOTHING по (source, bot_id, update_id) отсекает повтор', async () => {
    const update = { source: 'telegram', botId: 'bot-1', updateId: 9_007_199_254, payload: '{}' };

    const firstInsert = await database.db
      .insert(probePlatformUpdates)
      .values(update)
      .onConflictDoNothing({
        target: [
          probePlatformUpdates.source,
          probePlatformUpdates.botId,
          probePlatformUpdates.updateId,
        ],
      })
      .returning({ id: probePlatformUpdates.id });
    const repeatedInsert = await database.db
      .insert(probePlatformUpdates)
      .values({ ...update, payload: '{"повтор":true}' })
      .onConflictDoNothing({
        target: [
          probePlatformUpdates.source,
          probePlatformUpdates.botId,
          probePlatformUpdates.updateId,
        ],
      })
      .returning({ id: probePlatformUpdates.id });

    // Первая вставка вернула строку, повтор не вернул ничего: так вебхук узнаёт, что событие уже было.
    expect(firstInsert).toHaveLength(1);
    expect(repeatedInsert).toEqual([]);
    const stored = await database.db.select().from(probePlatformUpdates);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.payload).toBe('{}');
  });

  it('то же событие от другого бота или источника сохраняется', async () => {
    const base = { source: 'max', botId: 'bot-2', updateId: 1, payload: '{}' };

    await database.db.insert(probePlatformUpdates).values(base).onConflictDoNothing();
    await database.db
      .insert(probePlatformUpdates)
      .values({ ...base, botId: 'bot-3' })
      .onConflictDoNothing();
    await database.db
      .insert(probePlatformUpdates)
      .values({ ...base, source: 'bitrix24' })
      .onConflictDoNothing();

    const rows = await database.db
      .select()
      .from(probePlatformUpdates)
      .where(eq(probePlatformUpdates.updateId, 1));
    expect(rows).toHaveLength(3);
  });

  it('без ON CONFLICT повтор даёт ошибку уникальности 23505', async () => {
    const update = { source: 'amocrm', botId: 'scope-1', updateId: 5, payload: '{}' };
    await database.db.insert(probePlatformUpdates).values(update);

    // Drizzle оборачивает ошибку базы: код PostgreSQL лежит в cause.
    const error: unknown = await database.db
      .insert(probePlatformUpdates)
      .values(update)
      .then(
        () => null,
        (rejected: unknown) => rejected,
      );

    expect(error).toBeInstanceOf(Error);
    const cause = error instanceof Error ? error.cause : undefined;
    expect(cause).toMatchObject({ code: '23505' });
  });
});
