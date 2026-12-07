import type { FastifyInstance } from 'fastify';
import type { ApiSettings } from './api.ts';
import { buildApp } from './app.ts';
import { MemoryMailer } from './modules/auth/mailer.ts';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { startupFailureLine } from './startup-error.ts';

// Точка входа сервера: проверить настройки, собрать приложение, открыть порт.

function readConfigOrExit(): Config {
  try {
    return loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      // Неверные настройки: печатаем понятный текст без стека и не запускаемся.
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}

// База подключается, только если задан DATABASE_URL: без него сервер запускается как раньше
// (/health базу не трогает). Соединения открываются при первом запросе к базе, не при запуске.
// Почему import внутри функции: драйвер pg и Drizzle грузятся заметное время, а сервер
// без базы (тесты каркаса запускают его много раз) их не загружает вовсе.
async function connectDatabaseIfConfigured(app: FastifyInstance, config: Config): Promise<void> {
  if (config.database === undefined) {
    return;
  }
  const { connectServerDatabase } = await import('./db/connection.ts');
  const database = connectServerDatabase(config.database, (error) => {
    app.log.error({ err: error }, 'сбой соединения с базой');
  });
  app.addHook('onClose', () => database.close());
}

// Маршруты кабинета (/api) подключаются, только если задан CABINET_URL.
// Письма пока уходят в заглушку в памяти: настоящий сервис писем появится после ответа на В-7.
// DEV_LETTERS=true (не на боевом сервере): письма заглушки видны по GET /api/dev/letters.
function cabinetOptions(config: Config): { cabinet?: ApiSettings } {
  if (config.cabinet === undefined) {
    return {};
  }
  const mailer = new MemoryMailer();
  const devLetters = config.devLetters ? { devLetters: mailer } : {};
  return { cabinet: { ...config.cabinet, mailer, ...devLetters } };
}

const config = readConfigOrExit();
let app: FastifyInstance | undefined;

try {
  // buildApp тоже внутри try: он может упасть, например если proxy-addr не примет адрес.
  app = buildApp({
    logLevel: config.logLevel,
    trustProxy: config.trustProxy,
    ...cabinetOptions(config),
  });
  await connectDatabaseIfConfigured(app, config);
  await app.listen({ host: config.host, port: config.port });
  console.log(`Сервер запущен: http://${config.host}:${config.port}`);
} catch (error) {
  // Полная ошибка со стеком идёт в журнал: там работают вырезка секретов и маска токена.
  // Если упал сам buildApp, журнала ещё нет (app не задан), остаётся только строка ниже.
  // Почему свой try: запись тоже может бросить (pino не прочитал необычный объект ошибки),
  // а строка в stderr и process.exit(1) ниже должны выполниться всегда.
  try {
    app?.log.error({ err: error }, 'сервер не запустился');
  } catch {
    // Журнал не смог записать ошибку: причину покажет строка ниже.
  }
  // Короткая строка без стека в stderr нужна всегда: при LOG_LEVEL=silent журнал молчит,
  // а человек, который запускает сервер, должен увидеть причину.
  // Строка идёт мимо журнала, поэтому маска токена бота наложена в startupFailureLine.
  // startupFailureLine не бросает ни на каком значении, поэтому process.exit(1) выполнится.
  console.error(startupFailureLine(error));
  process.exit(1);
}
