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

// Отправляет запрос и возвращает ответ, проверенный схемой.
// path: адрес на нашем сервере, например '/health'.
export async function apiRequest<T>(
  path: string,
  schema: z.ZodType<T>,
  init: RequestInit = {},
): Promise<T> {
  const response = await send(path, init);
  const body = await readJson(response);

  if (!response.ok) {
    throw serverError(response.status, body);
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError('bad_response', badResponseMessage, response.status, null);
  }
  return parsed.data;
}

async function send(path: string, init: RequestInit): Promise<Response> {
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
  if (!parsed.success) {
    return new ApiError('server', genericMessage, status, null);
  }
  const code = parsed.data.error;
  // Object.hasOwn: код вроде "toString" не должен найти свойство прототипа объекта.
  const message = Object.hasOwn(messagesByCode, code) ? messagesByCode[code] : undefined;
  return new ApiError('server', message ?? genericMessage, status, code);
}
