import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { inject } from 'vitest';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';

// База для одного тестового файла: PostgreSQL внутри процесса (PGlite), без Docker (ТЗ, В-15).
export type TestDatabase = {
  // Подключение Drizzle: через него тесты пишут и читают данные.
  db: PgliteDatabase;
  // Сам PGlite: нужен для того, чего нет в Drizzle (например, очередь pg-boss).
  client: PGlite;
  close(): Promise<void>;
};

// Создаёт чистую базу в памяти и применяет миграции из папки migrationsFolder.
// Вызывать один раз на тестовый файл (в beforeAll): создание базы занимает секунды,
// а файлы тестов и так идут в отдельных процессах, базы между ними не смешиваются.
export async function createTestDatabase(migrationsFolder: string): Promise<TestDatabase> {
  // Без dataDir база живёт только в памяти и исчезает после close().
  // Открывается из снимка новой пустой базы (database-snapshot.setup.ts): так быстрее, чем initdb
  // в каждом файле, а база та же самая чистая.
  const snapshot = readFileSync(inject('emptyDatabaseSnapshot'));
  const client = await PGlite.create({ loadDataDir: new Blob([snapshot]) });
  const db = drizzle({ client });

  // Миграция упала: закрываем базу и отдаём ошибку дальше, чтобы открытая база не осталась висеть.
  try {
    await migrate(db, { migrationsFolder });
  } catch (error) {
    await client.close();
    throw error;
  }

  return {
    db,
    client,
    close: () => client.close(),
  };
}
