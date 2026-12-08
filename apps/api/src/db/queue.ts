import { PgBoss, type ConstructorOptions } from 'pg-boss';
import type { DatabaseSettings } from '../config.ts';
import {
  PLATFORM_UPDATES_QUEUE,
  PLATFORM_UPDATES_RETRY_LIMIT,
  REPLY_MESSAGES_QUEUE,
  REPLY_MESSAGES_RETRY_LIMIT,
  type JobQueue,
  type JobWorkers,
} from '../queue.ts';

// Очередь pg-boss (ТЗ 4, 10; TASK-024). Модули видят только типы из src/queue.ts.
//
// На сервере (требование Т-11 docs/security/TASK-012.md): приложение входит ролью saas_app
// и схему pgboss не создаёт и не меняет (migrate, createSchema, reindex выключены).
// Схему ставит владелец saas_owner командой pg-boss при развёртывании, права saas_app
// на неё выдаёт файл apps/api/db-init/queue-grants.sql (порядок в заметках TASK-024).

export type ServerQueue = JobQueue &
  JobWorkers & {
    stop(): Promise<void>;
  };

// Настройки очереди разбора событий: повтор до 5 раз (ТЗ 10) с растущей паузой от 5 с.
const platformUpdatesQueue = {
  retryLimit: PLATFORM_UPDATES_RETRY_LIMIT,
  retryDelay: 5,
  retryBackoff: true,
};

// Настройки очереди ответов менеджера (TASK-025): короткая пауза, ответ ждут в кабинете.
const replyMessagesQueue = {
  retryLimit: REPLY_MESSAGES_RETRY_LIMIT,
  retryDelay: 5,
};

// Обёртка над уже запущенным pg-boss: тесты передают свой (на PGlite), сервер свой.
export async function createQueue(boss: PgBoss): Promise<ServerQueue> {
  await boss.createQueue(PLATFORM_UPDATES_QUEUE, platformUpdatesQueue);
  await boss.createQueue(REPLY_MESSAGES_QUEUE, replyMessagesQueue);
  return {
    async send(name, data) {
      await boss.send(name, data);
    },
    async work(name, handler) {
      // batchSize по умолчанию 1: обработчик получает одну задачу.
      await boss.work(name, async (jobs) => {
        for (const job of jobs) {
          await handler({ data: job.data, retryCount: job.retryCount });
        }
      });
    },
    stop: () => boss.stop({ graceful: true, timeout: 10_000 }),
  };
}

// pg-boss сервера ролью приложения. onError: ошибки фоновых циклов pg-boss (событие error);
// без слушателя Node.js уронил бы процесс.
export async function startServerQueue(
  settings: DatabaseSettings,
  onError: (error: unknown) => void,
): Promise<ServerQueue> {
  const options: ConstructorOptions = {
    host: settings.host,
    port: settings.port,
    user: settings.user,
    database: settings.database,
    // Функцией, а не строкой: пароль не лежит обычным полем в настройках pg-boss.
    password: () => settings.password.reveal(),
    migrate: false,
    createSchema: false,
    reindex: false,
    // Задачи по расписанию (cron) пока не нужны.
    schedule: false,
  };
  const boss = new PgBoss(options);
  boss.on('error', onError);
  await boss.start();
  return createQueue(boss);
}
