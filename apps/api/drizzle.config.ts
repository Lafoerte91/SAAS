import { defineConfig } from 'drizzle-kit';

// Настройки drizzle-kit для схемы продукта (src/db/schema.ts).
// Создать миграцию после правки схемы, из apps/api:
//   npx drizzle-kit generate
// База для этой команды не нужна: drizzle-kit сравнивает схему с прошлыми снимками
// в src/db/migrations/meta. Подключения к базе здесь нет намеренно: миграции на сервере
// применяет роль-владелец saas_owner, её пароль в этот файл не попадает.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './src/db/migrations',
});
