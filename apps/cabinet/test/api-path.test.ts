import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ApiError,
  ApiPathError,
  apiPath,
  apiRequest,
  apiRequestWithoutBody,
} from '../src/api/client.ts';

// TASK-013, находка Н-2 (docs/security/TASK-011.md): apiRequest ходит только на свой сервер.

const pingSchema = z.object({ pong: z.literal(true) });

function stubFetchResponse(body: string | null, status: number) {
  const fetchMock = vi.fn(async () => new Response(body, { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

// Ловит ошибку любого вида, чтобы проверить её класс.
async function catchError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('ожидалась ошибка');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('apiRequest: путь только своего сервера (Н-2)', () => {
  it.each([
    // Таблица из отчёта security: путь уходит на чужой сайт.
    ['два слэша', '//evil.example/x'],
    ['слэш и обратная черта', '/\\evil.example/x'],
    ['две обратные черты', '\\\\evil.example/x'],
    ['обратная черта и слэш', '\\/evil.example'],
    ['слэш, обратная черта, слэш', '/\\/evil.example'],
    ['обратная черта в начале', '\\evil.example'],
    ['пробел в начале', ' //evil.example'],
    ['табуляция в начале', '\t//evil.example'],
    ['табуляция между слэшами', '/\t/evil.example'],
    ['перевод строки между слэшами', '/\n/evil.example'],
    ['полный адрес https', 'https://evil.example/x'],
    ['полный адрес http', 'http://evil.example/x'],
    ['адрес без протокола', 'evil.example/x'],
    // Путь не с «/» и путь с обратной чертой внутри.
    ['путь не с /', 'api/sites'],
    ['пустой путь', ''],
    ['обратная черта внутри', '/api/sites\\1'],
    // Выход из разрешённых префиксов /api/ и /health.
    ['выход из /api/ через .. (строка отчёта)', '/api/sites/../../health'],
    ['.. внутри разрешённого префикса', '/api/sites/a/../b'],
    ['точка как папка', '/api/./sites'],
    ['фрагмент', '/api/sites#x'],
    ['выход через .. в корень', '/api/../admin'],
    ['выход через закодированные точки', '/api/%2e%2e/admin'],
    ['чужой префикс', '/admin'],
    ['корень', '/'],
    ['/api без слэша', '/api'],
    ['похожий префикс /apiX', '/apiX/sites'],
    ['похожий префикс /healthX', '/healthX'],
  ])('%s: отклонён до вызова fetch', async (_name, path) => {
    const fetchMock = stubFetchResponse('{"pong":true}', 200);
    const error = await catchError(apiRequest(path, pingSchema));
    expect(error).toBeInstanceOf(ApiPathError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['/health', '/api/sites', '/api/sites/1?page=2', '/api/sites/%2E%2E%2Fadmin'])(
    'разрешённый путь %s: запрос уходит',
    async (path) => {
      const fetchMock = stubFetchResponse('{"pong":true}', 200);
      await apiRequest(path, pingSchema);
      expect(fetchMock).toHaveBeenCalledWith(path, expect.anything());
    },
  );

  it('неверный путь это ошибка программиста, а не ошибка сети', async () => {
    stubFetchResponse('{"pong":true}', 200);
    const error = await catchError(apiRequest('//evil.example/x', pingSchema));
    expect(error).toBeInstanceOf(ApiPathError);
    expect(error).not.toBeInstanceOf(ApiError);
  });

  it('путь в текст ошибки не попадает: в нём могут быть данные', async () => {
    stubFetchResponse('{"pong":true}', 200);
    const error = await catchError(apiRequest('//evil.example/secret_part', pingSchema));
    expect(error).toBeInstanceOf(ApiPathError);
    expect(String(error)).not.toContain('secret_part');
  });

  it('запрос без тела ответа тоже проверяет путь', async () => {
    const fetchMock = stubFetchResponse(null, 204);
    const error = await catchError(apiRequestWithoutBody('//evil.example/x'));
    expect(error).toBeInstanceOf(ApiPathError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('apiPath: части пути из данных', () => {
  const origin = 'https://cabinet.example';

  it('обычный идентификатор подставляется как есть', () => {
    expect(apiPath`/api/sites/${'42'}/links/${7}`).toBe('/api/sites/42/links/7');
  });

  it.each(['../admin', 'a/b', '../../health', 'a?x=1', 'a#frag', 'a b', 'a\\b', '%2e%2e', 'я/ю'])(
    'идентификатор %s не меняет путь',
    (id) => {
      const url = new URL(apiPath`/api/sites/${id}/links`, origin);
      const segments = url.pathname.split('/');
      expect(segments).toHaveLength(5);
      expect(segments.slice(0, 3)).toEqual(['', 'api', 'sites']);
      expect(decodeURIComponent(segments[3] ?? '')).toBe(id);
      expect(segments[4]).toBe('links');
      expect(url.search).toBe('');
      expect(url.hash).toBe('');
      expect(url.origin).toBe(origin);
    },
  );

  // encodeURIComponent точки не трогает, а «..» и «.» браузер считает шагом по папкам.
  it.each(['..', '.', ''])('идентификатор %j отклонён: он изменил бы путь', (id) => {
    expect(() => apiPath`/api/sites/${id}/links`).toThrow(ApiPathError);
  });
});

describe('apiRequestWithoutBody: ответ без тела', () => {
  it('204 No Content: без ошибки', async () => {
    const fetchMock = stubFetchResponse(null, 204);
    await expect(
      apiRequestWithoutBody('/api/sites/1', { method: 'DELETE' }),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sites/1',
      expect.objectContaining({ method: 'DELETE', credentials: 'include' }),
    );
  });

  it('ошибка сервера: ApiError с кодом, как у apiRequest', async () => {
    stubFetchResponse('{"error":"not_found"}', 404);
    const error = await catchError(apiRequestWithoutBody('/api/sites/1', { method: 'DELETE' }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ reason: 'server', status: 404, code: 'not_found' });
  });

  it('нет связи: ApiError network', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    const error = await catchError(apiRequestWithoutBody('/api/sites/1'));
    expect(error).toMatchObject({ reason: 'network' });
  });

  it('apiRequest со схемой на 204 по-прежнему bad_response: проверка схемой не ослаблена', async () => {
    stubFetchResponse(null, 204);
    const error = await catchError(apiRequest('/api/ping', pingSchema));
    expect(error).toMatchObject({ reason: 'bad_response', status: 204 });
  });
});
