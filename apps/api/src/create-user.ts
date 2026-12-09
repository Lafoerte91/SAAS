import { createInterface } from 'node:readline';
import { ConfigError, loadDatabaseSettings } from './config.ts';
import { runCreateUser } from './create-user-command.ts';
import { connectServerDatabase } from './db/connection.ts';

// Точка входа команды «создать пользователя» (TASK-026):
//   npm run create-user --workspace @saas/api -- --email owner@example.ru
// Входит в базу ролью приложения saas_app (DATABASE_URL), как и сервер: без обхода RLS.

// Первая строка стандартного ввода. Работает и с клавиатурой, и с перенаправлением
// (echo пароль | ...). Конец ввода без строки: пустой пароль, его отклонит проверка.
function readFirstLine(): Promise<string> {
  return new Promise((resolve) => {
    const lines = createInterface({ input: process.stdin });
    let answered = false;
    const answer = (line: string) => {
      if (!answered) {
        answered = true;
        lines.close();
        resolve(line);
      }
    };
    lines.once('line', answer);
    lines.once('close', () => answer(''));
  });
}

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
    return await runCreateUser({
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
    console.error(`Пользователь не создан: сбой (${name}). Проверьте, что база запущена.`);
    process.exitCode = 1;
  },
);
