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
    await expect(apiRequest('/ping', pingSchema)).resolves.toEqual({ pong: true });
  });

  it('отправляет cookie: credentials include', async () => {
    const fetchMock = stubFetchResponse('{"pong":true}', 200);
    await apiRequest('/ping', pingSchema);
    expect(fetchMock).toHaveBeenCalledWith(
      '/ping',
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('ответ неверного формата: ошибка bad_response', async () => {
    stubFetchResponse('{"pong":"да"}', 200);
    const error = await catchApiError(apiRequest('/ping', pingSchema));
    expect(error.reason).toBe('bad_response');
  });

  it('ответ не JSON: ошибка bad_response', async () => {
    stubFetchResponse('<html>прокси упал</html>', 200);
    const error = await catchApiError(apiRequest('/ping', pingSchema));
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
    const error = await catchApiError(apiRequest('/ping', pingSchema));
    expect(error.reason).toBe('network');
    expect(error.message).not.toContain('Failed');
  });

  it('тело ошибки сервера: код сохраняется, текст понятный', async () => {
    stubFetchResponse('{"error":"internal_error"}', 500);
    const error = await catchApiError(apiRequest('/ping', pingSchema));
    expect(error.reason).toBe('server');
    expect(error.status).toBe(500);
    expect(error.code).toBe('internal_error');
    expect(error.message).toBe('На сервере произошла ошибка. Попробуйте позже.');
  });

  it('неизвестный код ошибки: общий текст, код сервера на экран не идёт', async () => {
    stubFetchResponse('{"error":"<b>secret_detail</b>"}', 400);
    const error = await catchApiError(apiRequest('/ping', pingSchema));
    expect(error.reason).toBe('server');
    expect(error.message).toBe('Что-то пошло не так. Попробуйте позже.');
    expect(error.message).not.toContain('secret_detail');
  });

  it('ошибка без тела в формате сервера: общий текст', async () => {
    stubFetchResponse('Bad Gateway', 502);
    const error = await catchApiError(apiRequest('/ping', pingSchema));
    expect(error.reason).toBe('server');
    expect(error.status).toBe(502);
    expect(error.code).toBeNull();
    expect(error.message).not.toContain('Gateway');
  });
});
