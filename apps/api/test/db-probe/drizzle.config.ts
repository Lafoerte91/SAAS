import { defineConfig } from 'drizzle-kit';

// Настройки drizzle-kit только для пробной схемы TASK-012 (тесты, не продукт).
// Создать миграцию после правки schema.ts, из apps/api:
//   npx drizzle-kit generate --config test/db-probe/drizzle.config.ts
// База для этой команды не нужна: drizzle-kit сравнивает схему с прошлыми снимками в migrations/meta.
export default defineConfig({
  dialect: 'postgresql',
  schema: './test/db-probe/schema.ts',
  out: './test/db-probe/migrations',
});
