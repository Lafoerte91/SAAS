import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ApiError,
  ApiPathError,
  apiPath,
  apiRequest,
  apiRequestWithoutBody,
} from '../src/api/client.ts';

// tester: TASK-013, дополнительные граничные случаи к test/api-path.test.ts.
// Сеть подменена заглушкой fetch, настоящих запросов нет.

const pingSchema = z.object({ pong: z.literal(true) });

function stubFetchResponse(body: string | null, status: number) {
  const fetchMock = vi.fn(async () => new Response(body, { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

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

describe('tester: apiRequest, обход проверки пути', () => {
  it.each([
    ['схема javascript:', 'javascript:alert(1)'],
    ['схема data:', 'data:text/html,<b>x</b>'],
    ['схема blob:', 'blob:https://cabinet.example/1'],
    ['схема заглавными буквами', 'HTTPS://evil.example/x'],
    ['адрес без схемы с двоеточием', 'evil.example:443/x'],
    ['закодированные точки заглавными', '/api/%2E%2E/admin'],
    ['точка и закодированная точка', '/api/.%2e/admin'],
    ['закодированная точка и точка', '/api/%2e./admin'],
    ['одна закодированная точка как папка', '/api/%2e/sites'],
    ['.. в конце пути', '/api/sites/..'],
    ['перевод строки \\r\\n внутри', '/api/si\r\ntes'],
    ['нулевой символ', '/api/sites\u0000'],
    ['пробел в конце', '/api/sites '],
    ['пробел внутри', '/api/my sites'],
    ['полноширинный слэш', '／／evil.example'],
    ['регистр префикса /API/', '/API/sites'],
    ['регистр /Health', '/Health'],
    ['/health со слэшем на конце', '/health/'],
    ['/health/x', '/health/x'],
    ['/health. с точкой', '/health.'],
    ['пустой фрагмент', '/api/sites#'],
    ['обратная черта в строке запроса', '/api/sites?x=\\evil'],
  ])('%s: отклонён до вызова fetch', async (_name, path) => {
    const fetchMock = stubFetchResponse('{"pong":true}', 200);
    const error = await catchError(apiRequest(path, pingSchema));
    expect(error).toBeInstanceOf(ApiPathError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    '/health?check=1',
    '/api/sites?next=//evil.example',
    '/api/sites?url=https://evil.example/x',
    '/api/sites/..%2fadmin',
    '/api/sites/...',
  ])('путь %s остаётся на своём сервере: запрос уходит ровно по нему', async (path) => {
    const fetchMock = stubFetchResponse('{"pong":true}', 200);
    await apiRequest(path, pingSchema);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(path, expect.anything());
    const sent = new URL(path, window.location.origin);
    expect(sent.origin).toBe(window.location.origin);
  });

  it('ApiPathError это Error с именем ApiPathError, у него нет полей сетевой ошибки', async () => {
    stubFetchResponse('{"pong":true}', 200);
    const error = await catchError(apiRequest('/admin', pingSchema));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: 'ApiPathError' });
    expect(error).not.toHaveProperty('reason');
  });

  it('путь отклонён, даже если fetch недоступен: ошибка пути, а не «нет связи»', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    const error = await catchError(apiRequest('https://evil.example/x', pingSchema));
    expect(error).toBeInstanceOf(ApiPathError);
  });

  it('init не может отключить отправку cookie: credentials всегда include', async () => {
    const fetchMock = stubFetchResponse('{"pong":true}', 200);
    await apiRequest('/api/ping', pingSchema, { credentials: 'omit' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ping',
      expect.objectContaining({ credentials: 'include' }),
    );
  });
});

describe('tester: apiPath, кодирование частей', () => {
  const origin = 'https://cabinet.example';

  it('часть в строке запроса не добавляет параметров', () => {
    const path = apiPath`/api/sites?q=${'a&admin=1#x'}`;
    const url = new URL(path, origin);
    expect([...url.searchParams.keys()]).toEqual(['q']);
    expect(url.searchParams.get('q')).toBe('a&admin=1#x');
    expect(url.hash).toBe('');
  });

  it('несколько частей кодируются каждая отдельно', () => {
    expect(apiPath`/api/sites/${'a/b'}/links/${'?x'}`).toBe('/api/sites/a%2Fb/links/%3Fx');
  });

  it.each([
    ['число 0', 0, '0'],
    ['отрицательное число', -1, '-1'],
    ['три точки', '...', '...'],
    ['точки с пробелами', ' .. ', '%20..%20'],
    ['закодированные точки', '%2E%2E', '%252E%252E'],
    ['обратная черта', '\\', '%5C'],
  ])('%s подставляется как одна безопасная часть', (_name, part, encoded) => {
    expect(apiPath`/api/sites/${part}/links`).toBe(`/api/sites/${encoded}/links`);
  });

  it('путь без частей возвращается как написан', () => {
    expect(apiPath`/api/sites`).toBe('/api/sites');
  });

  it('часть с одиночной половинкой суррогатной пары: ошибка, путь не собирается', () => {
    expect(() => apiPath`/api/sites/${'\uD800'}/links`).toThrow();
  });

  it.each(['../../health', '../admin', 'a/../../x', '//evil.example', 'https://evil.example'])(
    'путь из apiPath с частью %s проходит проверку и уходит на свой сервер под /api/',
    async (part) => {
      const fetchMock = stubFetchResponse('{"pong":true}', 200);
      const path = apiPath`/api/sites/${part}`;
      await apiRequest(path, pingSchema);
      expect(fetchMock).toHaveBeenCalledWith(path, expect.anything());
      const url = new URL(path, origin);
      expect(url.origin).toBe(origin);
      expect(url.pathname.startsWith('/api/sites/')).toBe(true);
      expect(url.pathname.split('/')).toHaveLength(4);
    },
  );
});

describe('tester: apiRequestWithoutBody', () => {
  it('200 с телом: тело не нужно, без ошибки', async () => {
    stubFetchResponse('{"anything":1}', 200);
    await expect(
      apiRequestWithoutBody('/api/sites/1', { method: 'POST' }),
    ).resolves.toBeUndefined();
  });

  it('200 с телом не JSON: без ошибки, тело не проверяется', async () => {
    stubFetchResponse('<html>ok</html>', 200);
    await expect(apiRequestWithoutBody('/api/sites/1')).resolves.toBeUndefined();
  });

  it('500 со страницей ошибки прокси: ApiError server без кода, текст общий', async () => {
    stubFetchResponse('<html>502 Bad Gateway</html>', 500);
    const error = await catchError(apiRequestWithoutBody('/api/sites/1'));
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ reason: 'server', status: 500, code: null });
    expect(String((error as Error).message)).not.toContain('Bad Gateway');
  });

  it('ошибка с кодом, похожим на свойство объекта: общий текст, а не функция', async () => {
    stubFetchResponse('{"error":"toString"}', 400);
    const error = await catchError(apiRequestWithoutBody('/api/sites/1'));
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ reason: 'server', status: 400, code: 'toString' });
    expect(typeof (error as Error).message).toBe('string');
    expect((error as Error).message).not.toContain('function');
  });

  it('204 и credentials: cookie отправляются', async () => {
    const fetchMock = stubFetchResponse(null, 204);
    await apiRequestWithoutBody('/api/sites/1', { method: 'DELETE', credentials: 'omit' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sites/1',
      expect.objectContaining({ credentials: 'include' }),
    );
  });
});
