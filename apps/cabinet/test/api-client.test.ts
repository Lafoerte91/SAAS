import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ApiError, apiRequest } from '../src/api/client.ts';

const pingSchema = z.object({ pong: z.literal(true) });

// Заглушка fetch, которая отвечает заданным телом и кодом.
function stubFetchResponse(body: string, status: number) {
  const fetchMock = vi.fn(async () => new Response(body, { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

// Ловит ошибку обёртки, чтобы проверить её поля.
async function catchApiError(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) {
      return error;
    }
    throw error;
  }
  throw new Error('ожидалась ошибка ApiError');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('apiRequest', () => {
  it('возвращает ответ, разобранный схемой', async () => {
    stubFetchResponse('{"pong":true}', 200);
    await expect(apiRequest('/api/ping', pingSchema)).resolves.toEqual({ pong: true });
  });

  it('отправляет cookie: credentials include', async () => {
    const fetchMock = stubFetchResponse('{"pong":true}', 200);
    await apiRequest('/api/ping', pingSchema);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ping',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('ответ неверного формата: ошибка bad_response', async () => {
    stubFetchResponse('{"pong":"да"}', 200);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('bad_response');
  });

  it('ответ не JSON: ошибка bad_response', async () => {
    stubFetchResponse('<html>прокси упал</html>', 200);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('bad_response');
    expect(error.message).not.toContain('прокси');
  });

  it('сеть недоступна: ошибка network', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('network');
    expect(error.message).not.toContain('Failed');
  });

  it('тело ошибки сервера: код сохраняется, текст понятный', async () => {
    stubFetchResponse('{"error":"internal_error"}', 500);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('server');
    expect(error.status).toBe(500);
    expect(error.code).toBe('internal_error');
    expect(error.message).toBe('На сервере произошла ошибка. Попробуйте позже.');
  });

  it('неизвестный код ошибки: общий текст, код сервера на экран не идёт', async () => {
    stubFetchResponse('{"error":"<b>secret_detail</b>"}', 400);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('server');
    expect(error.message).toBe('Что-то пошло не так. Попробуйте позже.');
    expect(error.message).not.toContain('secret_detail');
  });

  it('ошибка без тела в формате сервера: общий текст', async () => {
    stubFetchResponse('Bad Gateway', 502);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('server');
    expect(error.status).toBe(502);
    expect(error.code).toBeNull();
    expect(error.message).not.toContain('Gateway');
  });
});

// Тексты, которые обёртка показывает человеку. Сверяем точное совпадение,
// чтобы текст сервера не мог «прилипнуть» к нашему.
const genericText = 'Что-то пошло не так. Попробуйте позже.';
const badResponseText = 'Сервер прислал непонятный ответ. Попробуйте позже.';

describe('apiRequest: дополнительные случаи (tester)', () => {
  it('известный код 400 validation_error: наш текст, текст сервера в сообщение не попадает', async () => {
    stubFetchResponse(
      '{"error":"validation_error","message":"server_secret_text","fields":[{"path":"email","message":"field_secret"}]}',
      400,
    );
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('server');
    expect(error.status).toBe(400);
    expect(error.code).toBe('validation_error');
    expect(error.message).toBe('Проверьте введённые данные.');
    expect(error.message).not.toContain('server_secret_text');
    expect(error.message).not.toContain('field_secret');
    expect(error.message).not.toContain('validation_error');
  });

  it('известный код 404 not_found: наш текст', async () => {
    stubFetchResponse('{"error":"not_found"}', 404);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.code).toBe('not_found');
    expect(error.message).toBe('Не найдено.');
  });

  it("credentials: 'omit' из вызова переписывается на include, остальные поля сохраняются", async () => {
    const fetchMock = stubFetchResponse('{"pong":true}', 200);
    await apiRequest('/api/ping', pingSchema, { method: 'POST', credentials: 'omit' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ping',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    );
  });

  it("credentials: 'same-origin' из вызова тоже переписывается на include", async () => {
    const fetchMock = stubFetchResponse('{"pong":true}', 200);
    await apiRequest('/api/ping', pingSchema, { credentials: 'same-origin' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ping',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('ответ 2xx с пустым телом: bad_response, без падения', async () => {
    stubFetchResponse('', 200);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('bad_response');
    expect(error.message).toBe(badResponseText);
    expect(error.code).toBeNull();
  });

  it('ответ 2xx не JSON (обрезанный JSON): bad_response, сырой текст не в сообщении', async () => {
    stubFetchResponse('{"pong":tr', 200);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('bad_response');
    expect(error.message).toBe(badResponseText);
    expect(error.message).not.toContain('pong');
  });

  it('ответ 2xx JSON null: bad_response', async () => {
    stubFetchResponse('null', 200);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('bad_response');
  });

  it.each(['toString', '__proto__', 'constructor', 'hasOwnProperty', 'valueOf'])(
    'код из прототипа объекта %s: общий текст',
    async (code) => {
      stubFetchResponse(JSON.stringify({ error: code }), 400);
      const error = await catchApiError(apiRequest('/api/ping', pingSchema));
      expect(error.reason).toBe('server');
      expect(typeof error.message).toBe('string');
      expect(error.message).toBe(genericText);
    },
  );

  it('сырое тело {"error":"__proto__"} (не через JSON.stringify): общий текст', async () => {
    stubFetchResponse('{"error":"__proto__"}', 400);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.message).toBe(genericText);
  });

  it.each([
    ['число', '{"error":500}'],
    ['объект', '{"error":{"code":"internal_error"}}'],
    ['массив', '{"error":["internal_error"]}'],
    ['null', '{"error":null}'],
    ['логическое', '{"error":true}'],
  ])('error не строкой (%s): общий текст, code null', async (_kind, body) => {
    stubFetchResponse(body, 500);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('server');
    expect(error.status).toBe(500);
    expect(error.code).toBeNull();
    expect(error.message).toBe(genericText);
  });

  it('тело ошибки целиком массив: общий текст', async () => {
    stubFetchResponse('["internal_error"]', 500);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.code).toBeNull();
    expect(error.message).toBe(genericText);
  });

  it('пустое тело ошибки: общий текст, code null', async () => {
    stubFetchResponse('', 500);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('server');
    expect(error.status).toBe(500);
    expect(error.code).toBeNull();
    expect(error.message).toBe(genericText);
  });

  it('пустой объект в теле ошибки: общий текст', async () => {
    stubFetchResponse('{}', 503);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.code).toBeNull();
    expect(error.message).toBe(genericText);
  });

  it('очень длинный код ошибки (1 МБ): общий текст, длинная строка не в сообщении', async () => {
    const longCode = 'x'.repeat(1024 * 1024);
    stubFetchResponse(JSON.stringify({ error: longCode }), 400);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('server');
    expect(error.message).toBe(genericText);
    expect(error.message.length).toBeLessThan(200);
  });

  it('очень длинное тело не JSON (1 МБ): общий текст', async () => {
    stubFetchResponse('<html>' + 'y'.repeat(1024 * 1024) + '</html>', 502);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.code).toBeNull();
    expect(error.message).toBe(genericText);
  });

  it('очень длинный успешный ответ неверного формата: bad_response', async () => {
    stubFetchResponse(JSON.stringify({ pong: 'z'.repeat(1024 * 1024) }), 200);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('bad_response');
    expect(error.message).toBe(badResponseText);
  });

  it('ошибка сети любого типа (не TypeError): network, текст браузера не в сообщении', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException('aborted_secret', 'AbortError');
      }),
    );
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error.reason).toBe('network');
    expect(error.status).toBeNull();
    expect(error.message).not.toContain('aborted_secret');
  });

  it('ApiError: имя и instanceof Error', async () => {
    stubFetchResponse('{"error":"internal_error"}', 500);
    const error = await catchApiError(apiRequest('/api/ping', pingSchema));
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('ApiError');
  });
});
