import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.ts';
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

const config = readConfigOrExit();
let app: FastifyInstance | undefined;

try {
  // buildApp тоже внутри try: он может упасть, например если proxy-addr не примет адрес.
  app = buildApp({ logLevel: config.logLevel, trustProxy: config.trustProxy });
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
