import { ConfigError, loadDatabaseSettings, type DatabaseSettings } from '../config.ts';
import { migrationSteps, runSteps } from './migrate.ts';

// Точка входа команды migrate (TASK-026): npm run migrate --workspace @saas/api
// Адрес базы владельца saas_owner берётся из MIGRATION_DATABASE_URL. Шаги: migrate.ts.

async function main(): Promise<number> {
  let owner: DatabaseSettings;
  try {
    owner = loadDatabaseSettings(process.env, 'MIGRATION_DATABASE_URL');
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
  await runSteps(migrationSteps(owner), (line) => console.log(line));
  console.log('Готово: база обновлена.');
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // Только текст ошибки: ошибки pg и Drizzle о сбое миграции содержат текст SQL из файлов
    // репозитория, паролей в них нет. Объект ошибки целиком не печатаем.
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Ошибка, база не обновлена до конца: ${message}`);
    process.exitCode = 1;
  },
);
