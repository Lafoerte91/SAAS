import { z } from 'zod';

// Обращение кабинета к серверу. Все запросы идут через apiRequest:
// так в одном месте решено, как отправляются cookie, как проверяется ответ
// и что видит человек при ошибке.

// Почему ошибка: сеть недоступна, сервер ответил ошибкой или прислал ответ не того формата.
export type ApiErrorReason = 'network' | 'server' | 'bad_response';

// Тело ошибки сервера: {"error": "код"} (apps/api/src/error-handlers.ts).
// Остальные поля (например, fields у validation_error) сейчас не нужны и отбрасываются.
const errorBodySchema = z.object({ error: z.string() });

// Тексты для экрана по коду ошибки сервера. Код с сервера на экран не выводится никогда:
// неизвестный код получает общий текст.
const messagesByCode: Record<string, string> = {
  internal_error: 'На сервере произошла ошибка. Попробуйте позже.',
  bad_request: 'Сервер не принял запрос. Обновите страницу и попробуйте ещё раз.',
  validation_error: 'Проверьте введённые данные.',
  not_found: 'Не найдено.',
  // Коды маршрутов входа (TASK-019, apps/api/src/modules/auth/routes.ts).
  invalid_credentials: 'Неверная почта или пароль.',
  email_not_verified:
    'Почта не подтверждена. Откройте ссылку из письма или запросите новое письмо.',
  invalid_token: 'Ссылка недействительна или устарела. Запросите новую.',
  unauthorized: 'Войдите в кабинет.',
  forbidden: 'Нет доступа.',
  forbidden_origin: 'Сервер отклонил запрос. Обновите страницу и попробуйте ещё раз.',
  too_many_requests: 'Слишком много попыток. Подождите немного и попробуйте снова.',
  // Коды маршрутов сайтов (TASK-021, apps/api/src/modules/sites/routes.ts).
  domain_taken: 'Сайт с таким доменом уже есть в аккаунте.',
  site_limit_reached: 'В аккаунте уже 50 сайтов: это предел. Удалите ненужный сайт.',
  // Коды маршрутов ботов (TASK-024, apps/api/src/modules/bots/routes.ts).
  bots_disabled: 'Подключение ботов выключено на сервере. Напишите в поддержку сервиса.',
  invalid_bot_token:
    'Telegram не принял токен. Скопируйте токен из @BotFather целиком или выпустите новый командой /token.',
  messenger_rejected: 'Telegram отклонил запрос. Попробуйте позже.',
  messenger_unavailable: 'Telegram не отвечает. Попробуйте через несколько минут.',
  bot_already_connected: 'Этот бот уже подключён в вашем аккаунте.',
  bot_taken: 'Этот бот подключён в другом аккаунте. Один бот работает только в одном аккаунте.',
  bot_limit_reached: 'В аккаунте уже 10 ботов: это предел. Удалите ненужного бота.',
  // Коды маршрутов чатов (TASK-025, apps/api/src/modules/conversations/routes.ts).
  bot_disconnected: 'Бот отключён: ответить нельзя. Подключите бота заново на странице «Боты».',
};

// Код ошибки неизвестен или тела нет (например, ответ прокси): текст по коду ответа HTTP.
const messagesByStatus: Record<number, string> = {
  401: 'Войдите в кабинет.',
  403: 'Нет доступа.',
  429: 'Слишком много попыток. Подождите немного и попробуйте снова.',
};

const genericMessage = 'Что-то пошло не так. Попробуйте позже.';
const networkMessage = 'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.';
const badResponseMessage = 'Сервер прислал непонятный ответ. Попробуйте позже.';

// Ошибка для экрана. message всегда наш текст, а не текст сервера или браузера.
export class ApiError extends Error {
  readonly reason: ApiErrorReason;
  // Код ответа HTTP; null, если ответа не было (нет связи).
  readonly status: number | null;
  // Код ошибки из тела ответа сервера ("internal_error" и т.п.); null, если тела нет.
  // Нужен коду кабинета для решений, на экран не выводится.
  readonly code: string | null;

  constructor(reason: ApiErrorReason, message: string, status: number | null, code: string | null) {
    super(message);
    this.name = 'ApiError';
    this.reason = reason;
    this.status = status;
    this.code = code;
  }
}

// Ошибка программиста: путь запроса ведёт не на наш сервер или собран неверно.
// Отдельный класс, а не ApiError: это не сбой сети или сервера, человеку её показывать
// не нужно, её нужно исправить в коде. Сам путь в текст не пишем: в нём могут быть данные.
export class ApiPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiPathError';
  }
}

// Куда кабинету можно ходить: всё под /api/ и адрес /health.
function isAllowedPathname(pathname: string): boolean {
  return pathname.startsWith('/api/') || pathname === '/health';
}

// Проверяет путь до вызова fetch (находка Н-2, docs/security/TASK-011.md).
// Почему так: браузер разбирает строку по правилам URL, и '//evil.example', '/\evil.example',
// ' //evil.example' или полный адрес увели бы запрос с телом (пароль, форма) на чужой сайт.
function checkApiPath(path: string): void {
  const origin = window.location.origin;
  let url: URL;
  try {
    // Разбираем так же, как это сделает браузер при запросе.
    url = new URL(path, origin);
  } catch {
    throw new ApiPathError('Путь запроса не разобран как адрес.');
  }
  const startsLikePath = path.startsWith('/') && !path.startsWith('//') && !path.includes('\\');
  // Путь после разбора должен совпасть с написанным. Не совпал: в нём были '..', '.',
  // табуляция, перевод строки или фрагмент, то есть запрос ушёл бы не туда, куда написано.
  const sameAsWritten = url.pathname + url.search === path;
  if (
    !startsLikePath ||
    url.origin !== origin ||
    !sameAsWritten ||
    !isAllowedPathname(url.pathname)
  ) {
    throw new ApiPathError('Путь запроса должен вести на наш сервер: /api/... или /health.');
  }
}

// Собирает путь с частями из данных: apiPath`/api/sites/${siteId}/links`.
// Это «шаблон с меткой»: функция получает куски текста и значения между ними отдельно.
// Каждое значение кодируется, поэтому '/', '?', '#' внутри идентификатора путь не меняют.
export function apiPath(texts: TemplateStringsArray, ...parts: (string | number)[]): string {
  let path = texts[0] ?? '';
  parts.forEach((part, index) => {
    path += encodePathPart(String(part)) + (texts[index + 1] ?? '');
  });
  return path;
}

function encodePathPart(part: string): string {
  // encodeURIComponent точки не трогает, а '..' и '.' браузер считает шагом по папкам.
  // Пустая часть дала бы другой адрес (список вместо одной записи).
  if (part === '' || part === '.' || part === '..') {
    throw new ApiPathError('Часть пути из данных пустая или состоит из точек.');
  }
  return encodeURIComponent(part);
}

// Что делать, когда сервер ответил 401 unauthorized (сессии нет или она истекла).
// Задаёт маршрутизатор (router.ts): сбросить сессию в памяти и перейти на вход.
// Почему через функцию, а не импорт маршрутизатора: клиент не зависит от страниц и маршрутов.
let unauthorizedHandler: (() => void) | undefined;

export function onUnauthorized(handler: (() => void) | undefined): void {
  unauthorizedHandler = handler;
}

export type RequestOptions = {
  // true: ответ 401 не вызывает общую обработку. Для GET /api/me: его ответ 401 разбирает
  // сам маршрутизатор при переходе на закрытую страницу.
  ignoreUnauthorized?: boolean;
};

// Отправляет запрос и возвращает ответ, проверенный схемой.
// path: адрес на нашем сервере, например '/health'. Части из данных: через apiPath.
export async function apiRequest<T>(
  path: string,
  schema: z.ZodType<T>,
  init: RequestInit = {},
  options: RequestOptions = {},
): Promise<T> {
  const response = await send(path, init);
  const body = await readJson(response);

  if (!response.ok) {
    throw failure(response.status, body, options);
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError('bad_response', badResponseMessage, response.status, null);
  }
  return parsed.data;
}

// Запрос, на который сервер отвечает без тела (204 No Content), например удаление.
// Отдельная функция, чтобы apiRequest всегда проверял тело схемой и не знал исключений.
export async function apiRequestWithoutBody(path: string, init: RequestInit = {}): Promise<void> {
  const response = await send(path, init);
  if (!response.ok) {
    throw failure(response.status, await readJson(response), {});
  }
}

// Ошибка ответа сервера. Код unauthorized (сессии нет): ещё и общая обработка 401.
// Только этот код, а не любой 401: неверный пароль при входе тоже 401 (invalid_credentials),
// но с него уводить со страницы входа нельзя.
function failure(status: number, body: unknown, options: RequestOptions): ApiError {
  const error = serverError(status, body);
  if (status === 401 && error.code === 'unauthorized' && options.ignoreUnauthorized !== true) {
    unauthorizedHandler?.();
  }
  return error;
}

async function send(path: string, init: RequestInit): Promise<Response> {
  // До try: неверный путь не должен превратиться в «нет связи».
  checkApiPath(path);
  try {
    // credentials: 'include': браузер отправляет cookie сессии вместе с запросом.
    return await fetch(path, { ...init, credentials: 'include' });
  } catch {
    // fetch бросает только при сбое сети. Текст браузера на экран не идёт.
    throw new ApiError('network', networkMessage, null, null);
  }
}

// Тело ответа как JSON. Не JSON (например, страница ошибки прокси): undefined.
async function readJson(response: Response): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    return body;
  } catch {
    return undefined;
  }
}

function serverError(status: number, body: unknown): ApiError {
  const parsed = errorBodySchema.safeParse(body);
  const code = parsed.success ? parsed.data.error : null;
  // Object.hasOwn: код вроде "toString" не должен найти свойство прототипа объекта.
  const byCode =
    code !== null && Object.hasOwn(messagesByCode, code) ? messagesByCode[code] : undefined;
  const byStatus = Object.hasOwn(messagesByStatus, status) ? messagesByStatus[status] : undefined;
  return new ApiError('server', byCode ?? byStatus ?? genericMessage, status, code);
}

// Текст для экрана по любой пойманной ошибке. ApiError: наш текст. Остальное (ошибка в коде
// кабинета): общий текст, а не текст исключения: в нём могут быть подробности для программиста.
export function errorText(error: unknown): string {
  return error instanceof ApiError ? error.message : genericMessage;
}
