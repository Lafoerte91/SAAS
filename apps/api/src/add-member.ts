import { runAddMember } from './add-member-command.ts';
import { ConfigError, loadDatabaseSettings } from './config.ts';
import { connectServerDatabase } from './db/connection.ts';
import { readFirstLine } from './stdin-line.ts';

// Точка входа команды «добавить сотрудника в аккаунт» (TASK-029):
//   npm run add-member --workspace @saas/api -- --owner owner@example.ru --email staff@example.ru
// Входит в базу ролью приложения saas_app (DATABASE_URL), как create-user: без обхода RLS.

async function main(): Promise<number> {
  let settings;
  try {
    settings = loadDatabaseSettings(process.env, 'DATABASE_URL');
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
  // Ошибку простаивающего соединения выводим коротко: полный объект ошибки pg
  // может содержать параметры запроса.
  const database = connectServerDatabase(settings, () => {
    console.error('Сбой соединения с базой.');
  });
  try {
    return await runAddMember({
      argv: process.argv.slice(2),
      env: process.env,
      readPasswordLine: readFirstLine,
      // В stderr: так в stdout не смешивается ничего, если вывод перенаправят.
      print: (line) => console.error(line),
    });
  } finally {
    await database.close();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // Без полного объекта ошибки: в ошибке базы бывают значения запроса (почта, хеш).
    const name = error instanceof Error ? error.name : typeof error;
    console.error(`Сотрудник не добавлен: сбой (${name}). Проверьте, что база запущена.`);
    process.exitCode = 1;
  },
);
