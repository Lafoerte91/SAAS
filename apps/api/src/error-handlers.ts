import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { HttpError } from './http-error.ts';
import { securityHeaders } from './security-headers.ts';

// Тела ответов об ошибках постоянные. Текст исключения, стек и адрес запроса
// наружу не уходят: в них бывают SQL, адреса внутренних сервисов и токены.
// Подробности пишутся только в журнал сервера.

// Список полей, не прошедших проверку. Только имена, без значений.
// path у Zod может содержать числа (номер элемента массива), поэтому String.
function invalidFields(error: ZodError): string[] {
  const fields = error.issues
    .map((issue) => issue.path.map(String).join('.'))
    .filter((field) => field !== '');
  return [...new Set(fields)];
}

// Код ответа из поля statusCode ошибки. Поля нет или это не целое число: считаем сбоем сервера (500).
// Объект может быть чем угодно, поэтому поле проверяем, а не берём на веру.
// Почему именно целое: дробный код (404.5) Node при отправке обрезает до 404,
// то есть посторонняя ошибка получила бы код клиента. Такую ошибку считаем сбоем сервера.
function statusCodeOf(error: object): number {
  if (
    'statusCode' in error &&
    typeof error.statusCode === 'number' &&
    Number.isInteger(error.statusCode)
  ) {
    return error.statusCode;
  }
  return 500;
}

// Ответ на сбой сервера: постоянное тело, полная ошибка со стеком только в журнал.
function replyInternalError(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  request.log.error({ err: error }, 'необработанная ошибка');
  return reply.status(500).send({ error: 'internal_error' });
}

// Тип параметра unknown, а не FastifyError: JavaScript разрешает бросить что угодно
// (throw null, throw 'строка', Promise.reject() без аргумента), и Fastify передаёт
// сюда это значение как есть. С unknown TypeScript не даст обратиться к полям без проверки.
function handleError(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  // Отказ, брошенный нашим кодом: код ответа и постоянный код ошибки из самого отказа.
  if (error instanceof HttpError) {
    request.log.info({ code: error.code }, 'отказ в запросе');
    return reply.status(error.statusCode).send({ error: error.code });
  }

  if (error instanceof ZodError) {
    request.log.info({ err: error }, 'входные данные не прошли проверку');
    return reply.status(400).send({ error: 'validation_error', fields: invalidFields(error) });
  }

  // Брошен не объект (null, undefined, строка, число): у него нет кода ответа.
  if (typeof error !== 'object' || error === null) {
    return replyInternalError(error, request, reply);
  }

  const statusCode = statusCodeOf(error);

  // 4xx: ошибка в запросе клиента (неверный JSON, слишком большое тело и т.п.).
  // Код ответа сохраняем, а текст от Fastify заменяем коротким постоянным.
  if (statusCode >= 400 && statusCode < 500) {
    request.log.info({ err: error }, 'ошибка в запросе клиента');
    return reply.status(statusCode).send({ error: 'bad_request' });
  }

  // Всё остальное: сбой на сервере.
  return replyInternalError(error, request, reply);
}

// Обёртка, которая не даёт обработчику ошибок упасть.
// Почему так: если обработчик сам бросит исключение (например, у ошибки поле statusCode
// с геттером, который бросает), Fastify передаст это исключение своему обработчику
// по умолчанию (node_modules/fastify/lib/error-handler.js, handleError), а тот отдаст
// клиенту текст исключения. Поэтому ловим всё здесь и отвечаем постоянным телом.
function handleErrorSafely(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  try {
    return handleError(error, request, reply);
  } catch (failure) {
    // Исходную ошибку в журнал сознательно не пишем и она теряется: именно на ней
    // обработчик и упал, и повторное чтение её полей может упасть снова.
    // Пишем то, что бросилось внутри обработчика.
    logHandlerFailure(failure, request);
    // Сейчас эта ветка недостижима: во всех ветках handleError запись в журнал идёт
    // до send, поэтому к моменту сбоя ответ ещё не отправлен. Это защита на будущее,
    // если в handleError появится код после send: повторная отправка вызвала бы ошибку Fastify.
    if (reply.sent) {
      return reply;
    }
    return reply.status(500).send({ error: 'internal_error' });
  }
}

// Постоянная строка для stderr, когда журнал не принял ни одной записи о сбое.
// Без подробностей: текст брошенного объекта может содержать секреты, а маски журнала тут нет.
const LOG_UNAVAILABLE_LINE = 'Сбой в обработчике ошибок: журнал недоступен\n';

// Запись о сбое обработчика в журнал, которая сама никогда не бросает.
// Почему каждая попытка в своём try: запись тоже может упасть (pino не прочитал брошенный объект,
// у которого бросает геттер message, или приёмник журнала бросил). Тогда исключение
// ушло бы в Fastify, и его обработчик по умолчанию отдал бы клиенту текст исключения.
// Три ступени (рекомендация docs/security/TASK-010.md, раздел 4):
// 1) запись с самим объектом ошибки;
// 2) запись без объекта: только тип брошенного значения. Полей объекта она не читает,
//    поэтому при рабочем приёмнике пройдёт, и след сбоя (время, номер запроса) останется;
// 3) приёмник не работает совсем: одна постоянная строка в stderr.
// Ответ клиенту важнее записи, поэтому если не удалось и это, молча продолжаем.
function logHandlerFailure(failure: unknown, request: FastifyRequest): void {
  try {
    request.log.error({ err: failure }, 'сбой в обработчике ошибок');
    return;
  } catch {
    // Первая запись не удалась: пробуем без объекта ошибки.
  }
  try {
    request.log.error(
      { failureType: typeof failure },
      'сбой в обработчике ошибок, ошибку прочитать не удалось',
    );
    return;
  } catch {
    // Журнал не принимает записи совсем: остаётся stderr.
  }
  try {
    process.stderr.write(LOG_UNAVAILABLE_LINE);
  } catch {
    // Некуда писать: продолжаем отвечать клиенту.
  }
}

function handleNotFound(_request: FastifyRequest, reply: FastifyReply) {
  return reply.status(404).send({ error: 'not_found' });
}

// Ошибки, которые Fastify находит до выбора маршрута, поэтому setErrorHandler и хуки
// (в том числе onSend с заголовками) на них не срабатывают:
// - неверный %-код в адресе (/%zz);
// - параметр маршрута длиннее maxParamLength (100 символов);
// - сбой асинхронной стратегии ограничений маршрута (FST_ERR_ASYNC_CONSTRAINT).
// Этот обработчик подключается опцией frameworkErrors в app.ts.
export function handleFrameworkError(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  // Хук onSend здесь не сработает, поэтому заголовки безопасности ставим явно.
  reply.headers(securityHeaders);

  // Сбой стратегии ограничений: это поломка на сервере, а не ошибка клиента,
  // поэтому 500 (так отвечает и сам Fastify без frameworkErrors).
  // Текст этой ошибки постоянный, адреса в нём нет, поэтому пишем её целиком.
  // Исходную ошибку стратегии Fastify сюда не передаёт: её нужно журналировать
  // в самой стратегии, если такая стратегия появится.
  if (error.code === 'FST_ERR_ASYNC_CONSTRAINT') {
    request.log.error({ err: error }, 'сбой асинхронного ограничения маршрута');
    return reply.status(500).send({ error: 'internal_error' });
  }

  // В тексте остальных ошибок Fastify есть адрес запроса, поэтому в журнал пишем только код.
  request.log.info({ code: error.code }, 'ошибка разбора адреса');

  // 414 URI Too Long: так Fastify отвечает на длинный параметр сам; код сохраняем.
  const statusCode = error.code === 'FST_ERR_MAX_PARAM_LENGTH' ? 414 : 400;
  return reply.status(statusCode).send({ error: 'bad_request' });
}

export function registerErrorHandlers(app: FastifyInstance): void {
  app.setErrorHandler(handleErrorSafely);
  app.setNotFoundHandler(handleNotFound);
}
