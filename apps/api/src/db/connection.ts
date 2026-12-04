import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { DatabaseSettings } from '../config.ts';
import { installTransactionRunner } from './access.ts';

// Подключение сервера к PostgreSQL через драйвер pg (TASK-014, Т-15).
// Вызывает только server.ts. Модулям этот файл не виден (правило ESLint).

export type ServerDatabase = {
  // Закрыть все соединения пула. После этого withAccount и withoutAccount снова недоступны.
  close(): Promise<void>;
};

// Создаёт пул соединений и делает его путём для withAccount и withoutAccount.
// Соединения открываются при первом запросе, не здесь: сервер запускается и без живой базы.
// onPoolError: сбой простаивающего соединения (база перезапустилась, сеть оборвалась).
// Без этого обработчика pg выбросил бы событие error, и процесс упал бы целиком.
export function connectServerDatabase(
  settings: DatabaseSettings,
  onPoolError: (error: unknown) => void,
): ServerDatabase {
  // Части адреса, а не строка подключения: строку pg хранил бы в настройках пула обычным полем,
  // и она попала бы в журнал вместе с паролем. Поле password pg прячет сам
  // (делает его неперечисляемым, node_modules/pg-pool/index.js).
  const pool = new Pool({
    host: settings.host,
    port: settings.port,
    user: settings.user,
    database: settings.database,
    password: settings.password.reveal(),
  });
  pool.on('error', onPoolError);

  const db = drizzle({ client: pool });
  const uninstall = installTransactionRunner((work) => db.transaction(work));

  return {
    close: async () => {
      uninstall();
      await pool.end();
    },
  };
}
