import type { LogLevel } from './config.ts';
import { hideDatabaseErrors, serializeError } from './log-database-errors.ts';

// Куда писать строки журнала. По умолчанию pino пишет в stdout,
// тесты подставляют свой приёмник, чтобы прочитать строки.
export type LogStream = { write(line: string): void };

// Пути в записи журнала, значения по которым заменяются на [REDACTED].
// `*` означает «любое поле на один уровень вглубь»: { user: { password } }.
// Глубже pino сам не ищет, поэтому крупные объекты целиком в журнал не кладём.
//
// Путей вида req.headers.* и res.headers.* здесь нет намеренно: под ключами req и res
// работают сериализаторы (serializeRequest ниже и стандартный для ответа у Fastify),
// они пишут только перечисленные поля, и заголовки туда не попадают совсем.
const redactPaths = [
  // Заголовки, записанные в журнал как { headers }.
  'headers.authorization',
  'headers.cookie',
  // Заголовок ответа: в имени дефис, поэтому путь в кавычках и скобках.
  'headers["set-cookie"]',
  // Поля с секретами сверху и на один уровень вглубь.
  'password',
  'token',
  'secret',
  '*.password',
  '*.token',
  '*.secret',
];

// Токен бота Telegram стоит прямо в адресе: https://api.telegram.org/bot<токен>/getMe.
// Он попадает в текст ошибок клиента Telegram и в адреса запросов.
// Токен имеет вид «число:строка»; двоеточие может прийти закодированным как %3A.
// Ищем именно этот вид, чтобы не портить обычные адреса вроде /bots/list.
const botTokenInUrl = /\/bot\d+(?::|%3A)[\w-]+/gi;

// Экспорт: этой же маской server.ts пропускает строку о сбое запуска (идёт мимо журнала).
export function maskBotTokens(line: string): string {
  return line.replace(botTokenInUrl, '/bot[REDACTED]');
}

// Адрес запроса без строки параметров (всего, что после «?»).
// В параметрах бывают одноразовые токены (/confirm?token=...), а redact ищет поля
// объекта и часть строки вырезать не умеет. Поэтому строку параметров не пишем совсем.
function pathWithoutQuery(url: string): string {
  const queryStart = url.indexOf('?');
  return queryStart === -1 ? url : url.slice(0, queryStart);
}

// То, что проверяет isRequest: объект со строковыми полями method и url.
type RequestLike = { method: string; url: string };

// Запись о запросе в журнале. host и remoteAddress есть, только если пришли строкой.
type SerializedRequest = { method: string; url: string; host?: string; remoteAddress?: string };

// Под ключом req сериализатор получает всё, что записано в журнал с этим ключом.
// Обычно это запрос Fastify, но наш код может записать и свой объект ({ req: { headers } }).
// Поэтому сначала проверяем, что перед нами похожее на запрос.
// Защитник типа обещает компилятору ровно то, что проверено (method и url),
// а не весь FastifyRequest: иначе TypeScript разрешил бы читать непроверенные поля.
function isRequest(value: unknown): value is RequestLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'url' in value &&
    typeof value.url === 'string' &&
    'method' in value &&
    typeof value.method === 'string'
  );
}

// Что пишется в журнал о запросе. Повторяет стандартный сериализатор Fastify
// (node_modules/fastify/lib/logger-pino.js), только адрес без строки параметров.
// Заголовки и тело сюда не входят. Порт клиента не пишем: для разбора сбоев он не нужен.
// Не запрос: пустой объект, чтобы в журнал не ушло ничего лишнего.
//
// host и ip пишем, только если это строки. Почему так: под ключом req может оказаться
// наш объект с объектом в host, а redact глубже одного уровня не ищет, и вложенные
// поля ушли бы в журнал. Не строка: поле в запись не добавляем.
function serializeRequest(value: unknown) {
  if (!isRequest(value)) {
    return {};
  }
  const result: SerializedRequest = { method: value.method, url: pathWithoutQuery(value.url) };
  if ('host' in value && typeof value.host === 'string') {
    result.host = value.host;
  }
  if ('ip' in value && typeof value.ip === 'string') {
    result.remoteAddress = value.ip;
  }
  return result;
}

// Настройки журнала для Fastify (pino встроен в Fastify).
// Без уровня журнал выключен: так приложение собирают тесты.
export function loggerOptions(logLevel: LogLevel | undefined, stream: LogStream | undefined) {
  if (logLevel === undefined) {
    return false;
  }

  const options = {
    level: logLevel,
    redact: redactPaths,
    // streamWrite получает уже готовую строку JSON перед записью.
    // Здесь токен ловится везде: в адресе запроса, тексте и стеке ошибки, сообщении.
    // logMethod: убирает ошибки базы из всех аргументов записи (log-database-errors.ts).
    hooks: { logMethod: hideDatabaseErrors, streamWrite: maskBotTokens },
    // Тело запроса и ответа в журнал не пишется: о запросе только поля из serializeRequest,
    // об ответе (стандартный сериализатор Fastify) только код.
    // err: стандартный сериализатор pino, но без ошибок базы (Н-5), см. log-database-errors.ts.
    serializers: { req: serializeRequest, err: serializeError },
  };

  // Приёмник не задан: pino пишет в stdout.
  if (stream === undefined) {
    return options;
  }
  return { ...options, stream };
}
