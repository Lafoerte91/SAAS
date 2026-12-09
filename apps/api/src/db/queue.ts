import { PgBoss, type ConstructorOptions } from 'pg-boss';
import type { DatabaseSettings } from '../config.ts';
import {
  CLEANUP_QUEUE,
  PLATFORM_UPDATES_QUEUE,
  PLATFORM_UPDATES_RETRY_LIMIT,
  REPLY_MESSAGES_QUEUE,
  REPLY_MESSAGES_RETRY_LIMIT,
  type JobQueue,
  type JobScheduler,
  type JobWorkers,
} from '../queue.ts';

// Очередь pg-boss (ТЗ 4, 10; TASK-024). Модули видят только типы из src/queue.ts.
//
// На сервере (требование Т-11 docs/security/TASK-012.md): приложение входит ролью saas_app
// и схему pgboss не создаёт и не меняет (migrate, createSchema, reindex выключены).
// Схему ставит владелец saas_owner командой pg-boss при развёртывании, права saas_app
// на неё выдаёт файл apps/api/db-init/queue-grants.sql (оба шага в команде migrate,
// src/db/migrate.ts, TASK-026).

export type ServerQueue = JobQueue &
  JobWorkers &
  JobScheduler & {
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

// Настройки очереди очистки (TASK-027). exclusive: в очереди не больше одной задачи, ждущей
// или идущей, поэтому два прохода очистки одновременно не идут. Без повторов: упавший проход
// повторит следующий запуск по расписанию.
const cleanupQueue = {
  policy: 'exclusive',
  retryLimit: 0,
} as const;

// Обёртка над уже запущенным pg-boss: тесты передают свой (на PGlite), сервер свой.
export async function createQueue(boss: PgBoss): Promise<ServerQueue> {
  await boss.createQueue(PLATFORM_UPDATES_QUEUE, platformUpdatesQueue);
  await boss.createQueue(REPLY_MESSAGES_QUEUE, replyMessagesQueue);
  await boss.createQueue(CLEANUP_QUEUE, cleanupQueue);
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
    async schedule(name, cron) {
      // Время cron в UTC (tz по умолчанию у pg-boss). Расписание хранится в таблице pg-boss
      // по имени очереди: повторный вызов при новом запуске сервера его заменяет.
      await boss.schedule(name, cron);
    },
    stop: () => boss.stop({ graceful: true, timeout: 10_000 }),
  };
}

// Как pg-boss работает в приложении (роль saas_app). Права saas_app в queue-grants.sql
// подобраны ровно под эти настройки (TASK-026), тест queue-grants.test.ts запускает
// pg-boss с ними же. Меняете настройку: прогоните тест, права могут понадобиться другие.
export const serverQueueBehavior = {
  // Схему не создаёт и не меняет: это делает владелец saas_owner командой migrate.
  migrate: false,
  createSchema: false,
  // Перестройка индексов (REINDEX) доступна только владельцу таблиц.
  reindex: false,
  // Задачи по расписанию (cron): фоновая очистка раз в час (TASK-027).
  schedule: true,
  // Явно выключено (так и по умолчанию): история счётчиков требует создавать и удалять
  // таблицы-разделы queue_stats каждый день, а это может только владелец.
  persistQueueStats: false,
  // Явно выключено (так и по умолчанию): предупреждения pg-boss идут в журнал событием,
  // в таблицу warning не пишутся, прав на неё у приложения нет.
  persistWarnings: false,
} as const;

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
    ...serverQueueBehavior,
  };
  const boss = new PgBoss(options);
  boss.on('error', onError);
  await boss.start();
  return createQueue(boss);
}
