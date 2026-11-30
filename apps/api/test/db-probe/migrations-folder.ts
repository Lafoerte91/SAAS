import { fileURLToPath } from 'node:url';

// Папка с пробными миграциями TASK-012 (только для тестов).
// Отдельный файл, а не schema.ts: schema.ts читает drizzle-kit, ему этот путь не нужен.
export const probeMigrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));
