// Очередь фоновых задач (ТЗ 4, 10; TASK-024). Модули видят только эти типы,
// сама очередь (pg-boss) подключается в db/queue.ts: модулям пакет pg-boss недоступен
// по правилу Т-4 (eslint.config.js), как и драйвер базы.
//
// В данные задачи кладутся только номера (требование Т-12 docs/security/TASK-012.md):
// очередь хранит задачи в своей схеме без RLS, тексты и токены туда не попадают.

export type JobData = Record<string, string>;

// Поставить задачу.
export type JobQueue = {
  send(name: string, data: JobData): Promise<void>;
};

// Задача в обработчике. retryCount: сколько повторов уже было (0 на первой попытке).
export type QueuedJob = { data: unknown; retryCount: number };

// Обработчик задач очереди. Бросил ошибку: задача будет повторена (до предела очереди).
export type JobHandler = (job: QueuedJob) => Promise<void>;

export type JobWorkers = {
  work(name: string, handler: JobHandler): Promise<void>;
};

// Ставить задачу по расписанию (cron, время UTC). Повторный вызов с тем же именем
// заменяет расписание, а не добавляет второе: сервер вызывает его при каждом запуске.
export type JobScheduler = {
  schedule(name: string, cron: string): Promise<void>;
};

// Очередь разбора событий мессенджеров (ТЗ 10, шаг 6).
export const PLATFORM_UPDATES_QUEUE = 'platform-updates';

// «Повтор до 5 раз» (ТЗ 10): 5 повторов после первой попытки, всего 6 попыток.
export const PLATFORM_UPDATES_RETRY_LIMIT = 5;

// Очередь отправки ответов менеджера посетителю (TASK-025). В задаче номер аккаунта
// и номер сообщения, текст берётся из базы.
export const REPLY_MESSAGES_QUEUE = 'reply-messages';

// Повторы только для сбоев нашей стороны (база): отказ мессенджера задача отмечает
// у сообщения сама и не бросает. Почему мало: каждая попытка после сбоя может
// отправить сообщение повторно, если сбой случился уже после отправки.
export const REPLY_MESSAGES_RETRY_LIMIT = 2;

// Фоновая очистка устаревших строк (TASK-027): сессии, ссылки из писем, визиты, сырые события.
export const CLEANUP_QUEUE = 'cleanup';

// Раз в час, в 17 минут (cron, UTC). Почему раз в час, а не раз в сутки: проход удаляет
// не больше заданного числа строк, и при частом запуске каждая пачка небольшая.
// Почему не ровно в начале часа: туда обычно ставят свои задачи и другие службы.
export const CLEANUP_SCHEDULE = '17 * * * *';
