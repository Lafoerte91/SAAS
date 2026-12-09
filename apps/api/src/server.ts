import type { FastifyInstance } from 'fastify';
import type { ApiSettings } from './api.ts';
import { buildApp } from './app.ts';
import { defaultCabinetDir, loadCabinetFiles, type CabinetFiles } from './cabinet-pages.ts';
import { startCleanupWorker } from './cleanup.ts';
import type { ServerDatabase } from './db/connection.ts';
import type { ServerQueue } from './db/queue.ts';
import { chooseMailer } from './modules/auth/choose-mailer.ts';
import type { BotsRuntime } from './modules/bots/runtime.ts';
import { startUpdateWorker } from './modules/conversations/process-update.ts';
import { startReplyWorker } from './modules/conversations/send-reply.ts';
import { createTelegramPlatform } from './modules/platforms/telegram/client.ts';
import { ConfigError, loadConfig, privacyPolicyWarning, type Config } from './config.ts';
import { closeInOrder, closeOnSignals } from './shutdown.ts';
import { startupFailureLine } from './startup-error.ts';
import { TokenCipher } from './token-cipher.ts';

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
async function connectDatabaseIfConfigured(
  app: FastifyInstance,
  config: Config,
): Promise<ServerDatabase | undefined> {
  if (config.database === undefined) {
    return undefined;
  }
  const { connectServerDatabase } = await import('./db/connection.ts');
  return connectServerDatabase(config.database, (error) => {
    app.log.error({ err: error }, 'сбой соединения с базой');
  });
}

// Боевой сервер сам раздаёт собранный кабинет (TASK-026). Сборки нет: не запускаемся,
// иначе по адресу кабинета были бы только ответы 404. В разработке кабинет раздаёт Vite.
async function cabinetFilesIfProduction(config: Config): Promise<CabinetFiles | undefined> {
  return config.production ? loadCabinetFiles(defaultCabinetDir) : undefined;
}

// Маршруты кабинета (/api) подключаются, только если задан CABINET_URL.
// Письма: по SMTP, если заданы настройки SMTP_*, иначе в заглушку в памяти (TASK-030).
// DEV_LETTERS=true (не на боевом сервере, без SMTP): письма заглушки видны по GET /api/dev/letters.
// Адрес и редакция политики (TASK-032) идут к маршрутам вместе с config.cabinet.
function cabinetOptions(config: Config, bots: BotsRuntime | undefined): { cabinet?: ApiSettings } {
  if (config.cabinet === undefined) {
    return {};
  }
  const { mailer, devLetters, warning } = chooseMailer(config);
  if (warning !== undefined) {
    console.warn(warning);
  }
  const policyWarning = privacyPolicyWarning(config);
  if (policyWarning !== undefined) {
    console.warn(policyWarning);
  }
  const devLettersOption = devLetters !== undefined ? { devLetters } : {};
  return { cabinet: { ...config.cabinet, mailer, ...devLettersOption, ...(bots ? { bots } : {}) } };
}

// Боты клиента (TASK-024): нужны кабинет, база, ключ шифрования и публичный адрес.
// Очередь pg-boss запускается только для них. Схему очереди ставит владелец базы
// при развёртывании (db/queue.ts), сервер её не создаёт.
async function startBotsIfConfigured(
  config: Config,
  onQueueError: (error: unknown) => void,
): Promise<{ runtime: BotsRuntime; queue: ServerQueue } | undefined> {
  if (config.cabinet === undefined || config.database === undefined) {
    return undefined;
  }
  if (config.bots === undefined) {
    console.warn(config.botsDisabledReason);
    return undefined;
  }
  const { startServerQueue } = await import('./db/queue.ts');
  const queue = await startServerQueue(config.database, onQueueError);
  const runtime: BotsRuntime = {
    cipher: new TokenCipher(config.bots.encryptionKey),
    publicUrl: config.bots.publicUrl,
    platforms: { telegram: createTelegramPlatform() },
    queue,
  };
  return { runtime, queue };
}

const config = readConfigOrExit();
let app: FastifyInstance | undefined;

try {
  // Сборка кабинета читается первой: без неё боевой сервер не запускается, и лучше узнать
  // это до подключения к очереди.
  const cabinetFiles = await cabinetFilesIfProduction(config);
  // Очередь до сборки приложения: маршрутам ботов она нужна при регистрации.
  // Ошибки фоновых циклов очереди идут в журнал приложения, когда оно уже собрано.
  const bots = await startBotsIfConfigured(config, (error) => {
    app?.log.error({ err: error }, 'сбой очереди');
  });
  // buildApp тоже внутри try: он может упасть, например если proxy-addr не примет адрес.
  app = buildApp({
    logLevel: config.logLevel,
    trustProxy: config.trustProxy,
    ...cabinetOptions(config, bots?.runtime),
    ...(cabinetFiles !== undefined ? { cabinetFiles } : {}),
  });
  const database = await connectDatabaseIfConfigured(app, config);
  if (bots !== undefined) {
    const { runtime, queue } = bots;
    await startUpdateWorker(queue, { ...runtime, log: app.log });
    await startReplyWorker(queue, { ...runtime, log: app.log });
    // Фоновая очистка устаревших строк раз в час (TASK-027): только при включённой очереди.
    await startCleanupWorker(queue, { log: app.log });
  }
  // Закрытие (TASK-026): к onClose HTTP уже закрыт и начатые запросы закончены,
  // затем очередь (её задачи ещё ходят в базу) и только потом пул базы.
  app.addHook('onClose', () =>
    closeInOrder([async () => bots?.queue.stop(), async () => database?.close()]),
  );
  await app.listen({ host: config.host, port: config.port });
  const started = app;
  // SIGTERM (docker stop) и SIGINT (Ctrl+C): закрыть всё и выйти.
  closeOnSignals(started, {
    signals: process,
    exit: (code) => process.exit(code),
    onError: (error) => started.log.error({ err: error }, 'сбой при остановке сервера'),
  });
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
