import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import type { TestProject } from 'vitest/node';

// Снимки баз для тестов (TASK-014). Почему так: создание новой базы PGlite занимает 2-3 с
// (внутри идёт initdb), при параллельных файлах ещё дольше, и npm test превысил 60 с.
// Здесь базы создаются один раз на весь прогон, а каждый тестовый файл открывает свою копию
// из снимка (loadDataDir), это около 0,4 с. Снимки лежат во временной папке и удаляются после прогона.
// - пустая база: для помощника createTestDatabase (пробные таблицы TASK-012);
// - база продукта: роли из файла инициализации и миграции продукта (createProductTestDatabase).

const rolesSqlPath = fileURLToPath(new URL('../../db-init/roles.sql', import.meta.url));
const migrationsFolder = fileURLToPath(new URL('../../src/db/migrations', import.meta.url));

declare module 'vitest' {
  export interface ProvidedContext {
    // Путь к файлу снимка новой пустой базы.
    emptyDatabaseSnapshot: string;
    // Путь к файлу снимка базы продукта.
    productDatabaseSnapshot: string;
  }
}

// Роли боевого сервера и миграции продукта.
async function buildProductDatabase(client: PGlite): Promise<void> {
  const db = drizzle({ client });
  // Роли создаёт помощник тестов файлом инициализации боевого сервера, а не миграция
  // (рекомендация reviewer к TASK-012). exec: файл из нескольких команд без параметров.
  await client.exec(readFileSync(rolesSqlPath, 'utf8'));
  // Миграции запускает владелец таблиц, как на боевом сервере. В PGlite нельзя войти
  // другой ролью, поэтому суперпользователь переключается на saas_owner на время миграций.
  await db.execute(sql`set role saas_owner`);
  await migrate(db, { migrationsFolder });
  await db.execute(sql`reset role`);
}

// Записать снимок базы в файл. 'none': без сжатия, так снимок открывается быстрее.
async function saveSnapshot(client: PGlite, path: string): Promise<void> {
  const snapshot = await client.dumpDataDir('none');
  writeFileSync(path, Buffer.from(await snapshot.arrayBuffer()));
}

export default async function setup(project: TestProject): Promise<() => void> {
  const folder = mkdtempSync(join(tmpdir(), 'saas-db-snapshot-'));
  const emptyPath = join(folder, 'empty.tar');
  const productPath = join(folder, 'product.tar');
  const removeFolder = () => rmSync(folder, { recursive: true, force: true });

  const client = await PGlite.create();
  try {
    await saveSnapshot(client, emptyPath);
    await buildProductDatabase(client);
    await saveSnapshot(client, productPath);
  } catch (error) {
    // Снимок не собрался (например, ошибка в миграции): временную папку не оставляем.
    removeFolder();
    throw error;
  } finally {
    await client.close();
  }

  project.provide('emptyDatabaseSnapshot', emptyPath);
  project.provide('productDatabaseSnapshot', productPath);
  return removeFolder;
}
