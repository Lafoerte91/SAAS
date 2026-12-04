import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { buildApp } from '../src/app.ts';
import { captureLogs } from './helpers/log-capture.ts';

const SECRET_DETAIL = 'secret internal detail: postgres://admin@db.internal/prod';

describe('необработанная ошибка в маршруте', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('клиент получает 500 с постоянным телом', async () => {
    app = buildApp();
    app.get('/boom', async () => {
      throw new Error(SECRET_DETAIL);
    });

    const response = await app.inject({ method: 'GET', url: '/boom' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
  });

  it('текст исключения, стек и версии не попадают в ответ', async () => {
    app = buildApp();
    app.get('/boom', async () => {
      throw new Error(SECRET_DETAIL);
    });

    const response = await app.inject({ method: 'GET', url: '/boom' });

    expect(response.body).not.toContain('secret internal detail');
    expect(response.body).not.toContain('db.internal');
    expect(response.body).not.toMatch(/stack|\bat /i);
    expect(response.body).not.toMatch(/fastify|node/i);
  });

  it('ошибка со своим кодом 5xx тоже отдаёт постоянное тело', async () => {
    app = buildApp();
    app.get('/unavailable', async () => {
      throw Object.assign(new Error(SECRET_DETAIL), { statusCode: 503 });
    });

    const response = await app.inject({ method: 'GET', url: '/unavailable' });

    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('secret internal detail');
  });

  it('полная ошибка со стеком пишется в журнал сервера', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    app.get('/boom', async () => {
      throw new Error('boom for the server log');
    });

    await app.inject({ method: 'GET', url: '/boom' });

    const errorLine = logs.lines
      .map((line) => z.looseObject({ level: z.number() }).parse(JSON.parse(line)))
      .find((entry) => entry.level === 50);
    expect(errorLine).toBeDefined();
    const serialized = JSON.stringify(errorLine);
    expect(serialized).toContain('boom for the server log');
    // Стек: строки вида "at функция (файл:строка)".
    expect(serialized).toMatch(/\\n\s+at /);
  });
});

describe('ошибка проверки входных данных (Zod)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  const bodySchema = z.object({
    email: z.email(),
    profile: z.object({ age: z.number().int() }),
  });

  function appWithValidatedRoute(): FastifyInstance {
    const instance = buildApp();
    instance.post('/check', async (request) => {
      bodySchema.parse(request.body);
      return { ok: true };
    });
    return instance;
  }

  it('отдаёт 400 с перечнем полей', async () => {
    app = appWithValidatedRoute();

    const response = await app.inject({
      method: 'POST',
      url: '/check',
      payload: { email: 'not-an-email', profile: { age: 'old' } },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: 'validation_error',
      fields: ['email', 'profile.age'],
    });
  });

  it('значения полей в ответ не попадают', async () => {
    app = appWithValidatedRoute();

    const response = await app.inject({
      method: 'POST',
      url: '/check',
      payload: { email: 'VALUE-MARKER-1', profile: { age: 'VALUE-MARKER-2' } },
    });

    expect(response.body).not.toContain('VALUE-MARKER');
  });
});

describe('ошибки запроса от самого Fastify', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('неверный JSON: 400 с коротким кодом, без текста парсера', async () => {
    app = buildApp();
    app.post('/echo', async () => ({ ok: true }));

    const response = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{bad',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'bad_request' });
  });
});

describe('tester: ошибка проверки Zod с вложенными полями', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  const nestedSchema = z.object({
    contact: z.object({ address: z.object({ city: z.string().min(2) }) }),
    items: z.array(z.object({ name: z.string() })),
  });

  it('отдаёт полный путь вложенного поля и номер элемента массива, без значений', async () => {
    app = buildApp();
    app.post('/nested', async (request) => {
      nestedSchema.parse(request.body);
      return { ok: true };
    });

    const response = await app.inject({
      method: 'POST',
      url: '/nested',
      payload: { contact: { address: { city: 'X' } }, items: [{ name: 'ok' }, { name: 12345 }] },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: 'validation_error',
      fields: ['contact.address.city', 'items.1.name'],
    });
    expect(response.body).not.toContain('12345');
  });

  it('пустое тело при обязательных полях: 400, а не 500', async () => {
    app = buildApp();
    app.post('/nested', async (request) => {
      nestedSchema.parse(request.body ?? {});
      return { ok: true };
    });

    const response = await app.inject({ method: 'POST', url: '/nested' });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'validation_error', fields: ['contact', 'items'] });
  });
});

describe('tester: ошибка с кодом 4xx из обработчика', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it.each([400, 401, 403, 404, 409, 422])(
    'код %i сохраняется, текст ошибки в ответ не попадает',
    async (statusCode) => {
      app = buildApp();
      app.get('/client-error', async () => {
        throw Object.assign(new Error(SECRET_DETAIL), { statusCode });
      });

      const response = await app.inject({ method: 'GET', url: '/client-error' });

      expect(response.statusCode).toBe(statusCode);
      expect(response.json()).toEqual({ error: 'bad_request' });
      expect(response.body).not.toContain('secret internal detail');
      expect(response.body).not.toContain('db.internal');
    },
  );
});

describe('tester: слишком большое тело', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('413 с постоянным телом и заголовками безопасности', async () => {
    app = buildApp();
    app.post('/echo', async () => ({ ok: true }));
    // Fastify по умолчанию принимает тело до 1 МБ. Посылаем больше.
    const bigValue = 'BIG-BODY-MARKER'.repeat(80_000);

    const response = await app.inject({
      method: 'POST',
      url: '/echo',
      payload: { value: bigValue },
    });

    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({ error: 'bad_request' });
    expect(response.body).not.toContain('BIG-BODY-MARKER');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['strict-transport-security']).toMatch(/^max-age=\d+/);
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });
});

describe('tester: неверный JSON не раскрывает тело', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  // Короткое тело: текст ошибки парсера V8 может процитировать его целиком.
  const BROKEN_BODY = 'JSONLEAK';

  it('в ответе нет куска тела', async () => {
    app = buildApp();
    app.post('/echo', async () => ({ ok: true }));

    const response = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: BROKEN_BODY,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'bad_request' });
    expect(response.body).not.toContain('JSONLEAK');
  });

  it('в журнале нет куска тела', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'trace', logStream: logs.stream });
    app.post('/echo', async () => ({ ok: true }));

    await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: BROKEN_BODY,
    });

    expect(logs.text()).toContain('ошибка в запросе клиента');
    expect(logs.text()).not.toContain('JSONLEAK');
  });
});

describe('tester: прочие ошибки запроса от Fastify', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('пустое тело с content-type application/json: 400 с постоянным телом', async () => {
    app = buildApp();
    app.post('/echo', async () => ({ ok: true }));

    const response = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: '',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'bad_request' });
  });

  it('неподдерживаемый тип содержимого: 415 с постоянным телом, тип не подставляется', async () => {
    app = buildApp();
    app.post('/echo', async () => ({ ok: true }));

    const response = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/x-ctype-marker' },
      payload: 'data',
    });

    expect(response.statusCode).toBe(415);
    expect(response.json()).toEqual({ error: 'bad_request' });
    expect(response.body).not.toContain('ctype-marker');
  });
});

// Н-3 из docs/security/TASK-009.md: JavaScript разрешает бросать что угодно,
// не только объект ошибки. Обработчик ошибок не должен на этом ломаться.
describe('брошено не-ошибка: null, undefined, строка, число', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  // Каждый маршрут отказывает своим значением. Promise.reject() без аргумента
  // так делают некоторые библиотеки при отмене или таймауте.
  const cases = [
    {
      name: 'throw null',
      handler: async () => {
        throw null;
      },
    },
    {
      name: 'throw undefined',
      handler: async () => {
        throw undefined;
      },
    },
    { name: 'Promise.reject() без аргумента', handler: () => Promise.reject() },
    {
      name: "throw 'строка'",
      handler: async () => {
        throw 'NON-ERROR-STRING-MARKER';
      },
    },
    {
      name: 'throw 42',
      handler: async () => {
        throw 42;
      },
    },
  ];

  it.each(cases)('$name: 500, постоянное тело, заголовки безопасности', async ({ handler }) => {
    app = buildApp();
    app.get('/odd', handler);

    const response = await app.inject({ method: 'GET', url: '/odd' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(response.body).not.toContain('NON-ERROR-STRING-MARKER');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['strict-transport-security']).toMatch(/^max-age=\d+/);
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  it.each(cases)('$name: запись уровня error в журнале', async ({ handler }) => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    app.get('/odd', handler);

    await app.inject({ method: 'GET', url: '/odd' });

    const errorEntries = logs.lines
      .map((line) => z.looseObject({ level: z.number(), msg: z.string() }).parse(JSON.parse(line)))
      .filter((entry) => entry.level === 50);
    expect(errorEntries.map((entry) => entry.msg)).toContain('необработанная ошибка');
  });
});

describe('исключение внутри самого обработчика ошибок', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  // Ошибка, у которой чтение statusCode бросает исключение. Обработчик читает
  // statusCode, падает, и без защиты Fastify отдал бы клиенту текст этого исключения.
  function errorWithBrokenStatusCode(): Error {
    const error = new Error('outer error');
    Object.defineProperty(error, 'statusCode', {
      get() {
        throw new Error('GETTER-SECRET-MARKER');
      },
    });
    return error;
  }

  it('клиент получает 500 internal_error, а не ответ Fastify с текстом исключения', async () => {
    app = buildApp();
    app.get('/broken', async () => {
      throw errorWithBrokenStatusCode();
    });

    const response = await app.inject({ method: 'GET', url: '/broken' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(response.body).not.toContain('GETTER-SECRET-MARKER');
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  it('сбой обработчика пишется в журнал уровнем error', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    app.get('/broken', async () => {
      throw errorWithBrokenStatusCode();
    });

    await app.inject({ method: 'GET', url: '/broken' });

    const errorEntries = logs.lines
      .map((line) => z.looseObject({ level: z.number(), msg: z.string() }).parse(JSON.parse(line)))
      .filter((entry) => entry.level === 50);
    expect(errorEntries.map((entry) => entry.msg)).toContain('сбой в обработчике ошибок');
  });
});

// Когда журнал не принимает записи, обработчик ошибок пишет одну постоянную строку в stderr
// (TASK-014, хвост TASK-010; сама строка проверяется в error-log-fallback.test.ts).
// Здесь она только засоряла бы вывод прогона, поэтому stderr на время тестов блока заглушён.
// Проверки тестов от этого не меняются: ответ клиенту и вызовы журнала проверяются как раньше.
function muteStderr(): void {
  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
}

// Пункт 1 «на заметку» из docs/security/TASK-010.md: если внутри catch обёртки
// падает сама запись в журнал, клиент всё равно получает наше постоянное тело.
describe('сбой записи в журнал внутри обработчика ошибок', () => {
  let app: FastifyInstance | undefined;

  muteStderr();

  afterEach(async () => {
    await app?.close();
  });

  function errorWithBrokenStatusCode(thrownByGetter: unknown): object {
    return {
      get statusCode(): number {
        throw thrownByGetter;
      },
    };
  }

  it('приёмник журнала бросает на записи о сбое: 500 internal_error', async () => {
    // Приёмник бросает только на записи о сбое обработчика, остальные записи принимает.
    const stream = {
      write(line: string) {
        if (line.includes('сбой в обработчике ошибок')) {
          throw new Error('LOG-SINK-SECRET');
        }
      },
    };
    app = buildApp({ logLevel: 'info', logStream: stream });
    app.get('/broken', async () => {
      throw errorWithBrokenStatusCode(new Error('GETTER-FAILED'));
    });

    const response = await app.inject({ method: 'GET', url: '/broken' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(response.body).not.toContain('LOG-SINK-SECRET');
    expectSecurityHeaders(response.headers);
  });

  it('pino не может прочитать брошенное в обработчике: 500 internal_error', async () => {
    // Объект из отчёта security: геттер message бросает, поэтому pino падает при записи.
    const unreadable = {
      get message(): string {
        throw new Error('INNER-SECRET');
      },
    };
    app = buildApp({ logLevel: 'info', logStream: captureLogs().stream });
    app.get('/broken', async () => {
      throw errorWithBrokenStatusCode(unreadable);
    });

    const response = await app.inject({ method: 'GET', url: '/broken' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(response.body).not.toContain('INNER-SECRET');
    expectSecurityHeaders(response.headers);
  });
});

// tester: журнал бросает на любой записи (приёмник недоступен целиком), а не только
// на записи о сбое обработчика. Уровень error: до обработчика ошибок записей нет,
// поэтому первая бросающая запись идёт из самого обработчика ошибок.
describe('tester: приёмник журнала бросает на любой записи', () => {
  let app: FastifyInstance | undefined;

  muteStderr();

  afterEach(async () => {
    await app?.close();
  });

  function alwaysThrowingStream() {
    let attempts = 0;
    return {
      stream: {
        write(): void {
          attempts += 1;
          throw new Error(`LOG-SINK-DOWN-${LEAK_MARKER}`);
        },
      },
      attempts: () => attempts,
    };
  }

  it.each([
    { name: 'обычная ошибка (ветка 500)', thrown: () => new Error(LEAK_MARKER) },
    { name: 'брошен null', thrown: () => null },
    {
      name: 'statusCode с бросающим геттером',
      thrown: () => ({
        get statusCode(): number {
          throw new Error(LEAK_MARKER);
        },
      }),
    },
  ])(
    'уровень error, $name: 500 internal_error, 4 заголовка, текст не раскрыт',
    async ({ thrown }) => {
      const sink = alwaysThrowingStream();
      app = buildApp({ logLevel: 'error', logStream: sink.stream });
      app.get('/sink-down', async () => {
        throw thrown();
      });

      const response = await app.inject({ method: 'GET', url: '/sink-down' });

      // Приёмник действительно вызывался и бросал: иначе тест ничего не проверяет.
      expect(sink.attempts()).toBeGreaterThan(0);
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ error: 'internal_error' });
      expect(response.body).not.toContain(LEAK_MARKER);
      expect(response.body).not.toContain('LOG-SINK-DOWN');
      expectSecurityHeaders(response.headers);
    },
  );

  // Уровень info при приёмнике, бросающем на любой записи, здесь не проверяется:
  // первой бросает запись Fastify «incoming request» (lib/log-controller.js) ещё до маршрута
  // и до setErrorHandler, ответ не уходит вовсе. Это вне обработчика ошибок, см. «Заметки» TASK-010.
  // Поэтому для info приёмник пропускает только собственные записи Fastify о запросе
  // и бросает на всех записях нашего кода.
  it.each([
    { name: 'ошибка с кодом 404 (ветка 4xx, запись info)', statusCode: 404 },
    { name: 'обычная ошибка (ветка 500, запись error)', statusCode: undefined },
  ])('уровень info, $name: 500 internal_error, 4 заголовка', async ({ statusCode }) => {
    let ourWrites = 0;
    const stream = {
      write(line: string): void {
        if (line.includes('incoming request') || line.includes('request completed')) {
          return;
        }
        ourWrites += 1;
        throw new Error(`LOG-SINK-DOWN-${LEAK_MARKER}`);
      },
    };
    app = buildApp({ logLevel: 'info', logStream: stream });
    app.get('/sink-down', async () => {
      throw Object.assign(new Error(LEAK_MARKER), statusCode === undefined ? {} : { statusCode });
    });

    const response = await app.inject({ method: 'GET', url: '/sink-down' });

    // Бросили и запись ветки, и запись о сбое обработчика.
    expect(ourWrites).toBeGreaterThanOrEqual(2);
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(response.body).not.toContain(LEAK_MARKER);
    expect(response.body).not.toContain('LOG-SINK-DOWN');
    expectSecurityHeaders(response.headers);
  });
});

describe('неизвестный маршрут: свой обработчик 404', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('отвечает 404 с постоянным телом', async () => {
    app = buildApp();

    const response = await app.inject({ method: 'GET', url: '/no-such-route' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
  });

  it('адрес запроса в ответ не подставляется', async () => {
    app = buildApp();

    const response = await app.inject({ method: 'GET', url: '/%3Cscript%3Ealert(1)%3C/script%3E' });

    expect(response.body).not.toMatch(/script|alert/i);
    expect(response.body).not.toContain('GET');
  });
});

// tester: прочие значения, которые можно бросить, и коды ответа вне 400–499.
// Ожидание везде одно: постоянное тело, четыре заголовка безопасности, текст не раскрыт.
const LEAK_MARKER = 'TESTER-LEAK-MARKER';

function expectSecurityHeaders(headers: Record<string, unknown>): void {
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['referrer-policy']).toBe('no-referrer');
  expect(headers['strict-transport-security']).toMatch(/^max-age=\d+/);
  expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
}

describe('tester: брошены прочие значения, не объекты ошибки', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  function nullPrototypeObject(): object {
    const value: Record<string, unknown> = Object.create(null);
    value.message = LEAK_MARKER;
    return value;
  }

  const cases: { name: string; value: () => unknown }[] = [
    { name: 'false', value: () => false },
    { name: '0', value: () => 0 },
    { name: 'пустая строка', value: () => '' },
    { name: "Symbol('x')", value: () => Symbol(LEAK_MARKER) },
    { name: 'массив', value: () => [LEAK_MARKER, { statusCode: 404 }] },
    {
      name: 'функция',
      value: () =>
        function leaky() {
          return LEAK_MARKER;
        },
    },
    { name: 'объект без прототипа', value: nullPrototypeObject },
  ];

  it.each(cases)('$name: 500 internal_error, заголовки, текст не раскрыт', async ({ value }) => {
    app = buildApp();
    app.get('/odd', async () => {
      throw value();
    });

    const response = await app.inject({ method: 'GET', url: '/odd' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(response.body).not.toContain(LEAK_MARKER);
    expectSecurityHeaders(response.headers);
  });

  it.each(cases)('$name: запись уровня error в журнале', async ({ value }) => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    app.get('/odd', async () => {
      throw value();
    });

    await app.inject({ method: 'GET', url: '/odd' });

    const errorEntries = logs.lines
      .map((line) => z.looseObject({ level: z.number(), msg: z.string() }).parse(JSON.parse(line)))
      .filter((entry) => entry.level === 50);
    expect(errorEntries.length).toBeGreaterThan(0);
  });
});

describe('tester: statusCode вне целых 400–499', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it.each([
    { name: 'NaN', statusCode: Number.NaN },
    { name: 'Infinity', statusCode: Number.POSITIVE_INFINITY },
    { name: '-Infinity', statusCode: Number.NEGATIVE_INFINITY },
    { name: '99', statusCode: 99 },
    { name: '600', statusCode: 600 },
    { name: '404.5', statusCode: 404.5 },
    { name: '399.9', statusCode: 399.9 },
    { name: '499.5', statusCode: 499.5 },
    { name: 'отрицательный -404', statusCode: -404 },
    { name: '0', statusCode: 0 },
  ])('$name: 500 internal_error, заголовки, текст не раскрыт', async ({ statusCode }) => {
    app = buildApp();
    app.get('/odd-status', async () => {
      throw Object.assign(new Error(LEAK_MARKER), { statusCode });
    });

    const response = await app.inject({ method: 'GET', url: '/odd-status' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(response.body).not.toContain(LEAK_MARKER);
    expectSecurityHeaders(response.headers);
  });

  it.each([400, 499])('граница %i: 4xx bad_request, заголовки', async (statusCode) => {
    app = buildApp();
    app.get('/edge-status', async () => {
      throw Object.assign(new Error(LEAK_MARKER), { statusCode });
    });

    const response = await app.inject({ method: 'GET', url: '/edge-status' });

    expect(response.statusCode).toBe(statusCode);
    expect(response.json()).toEqual({ error: 'bad_request' });
    expect(response.body).not.toContain(LEAK_MARKER);
    expectSecurityHeaders(response.headers);
  });

  it('statusCode у объекта без прототипа: тоже только целые 400–499', async () => {
    app = buildApp();
    app.get('/odd-status', async () => {
      const value: Record<string, unknown> = Object.create(null);
      value.statusCode = 404.5;
      value.message = LEAK_MARKER;
      throw value;
    });

    const response = await app.inject({ method: 'GET', url: '/odd-status' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(response.body).not.toContain(LEAK_MARKER);
  });
});

describe('tester: у ошибки бросает геттер message или stack', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  function errorWithThrowingGetter(field: 'message' | 'stack', statusCode?: number): Error {
    const error = new Error('outer');
    Object.defineProperty(error, field, {
      get() {
        throw new Error(`${LEAK_MARKER}-${field}`);
      },
    });
    if (statusCode !== undefined) {
      Object.assign(error, { statusCode });
    }
    return error;
  }

  it.each([
    { field: 'message' as const, statusCode: undefined, expected: 500 },
    { field: 'stack' as const, statusCode: undefined, expected: 500 },
    { field: 'message' as const, statusCode: 404, expected: 404 },
    { field: 'stack' as const, statusCode: 404, expected: 404 },
  ])(
    '$field, statusCode $statusCode: постоянное тело, заголовки, текст не раскрыт',
    async ({ field, statusCode, expected }) => {
      app = buildApp({ logLevel: 'info', logStream: captureLogs().stream });
      app.get('/getter', async () => {
        throw errorWithThrowingGetter(field, statusCode);
      });

      const response = await app.inject({ method: 'GET', url: '/getter' });

      // 4xx: если запись в журнал упала, обработчик отвечает 500; если нет, 404.
      // Для обоих путей тело постоянное.
      if (expected === 500) {
        expect(response.statusCode).toBe(500);
        expect(response.json()).toEqual({ error: 'internal_error' });
      } else {
        expect([404, 500]).toContain(response.statusCode);
        expect(['bad_request', 'internal_error']).toContain(
          z.object({ error: z.string() }).parse(response.json()).error,
        );
      }
      expect(response.body).not.toContain(LEAK_MARKER);
      expectSecurityHeaders(response.headers);
    },
  );

  it.each(['message', 'stack'] as const)(
    '%s: без журнала (logLevel не задан) тоже постоянное тело',
    async (field) => {
      app = buildApp();
      app.get('/getter', async () => {
        throw errorWithThrowingGetter(field);
      });

      const response = await app.inject({ method: 'GET', url: '/getter' });

      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ error: 'internal_error' });
      expect(response.body).not.toContain(LEAK_MARKER);
    },
  );
});

describe('tester: токен бота в ошибке при сбое обработчика', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  const FAKE_TOKEN = '123456789:AAFakeHandlerToken_only-1';

  function tokenErrorWithBrokenStatusCode(): Error {
    const error = new Error(`request to https://api.telegram.org/bot${FAKE_TOKEN}/getMe failed`);
    Object.defineProperty(error, 'statusCode', {
      get() {
        throw new Error(`getter failed for /bot${FAKE_TOKEN}/sendMessage`);
      },
    });
    return error;
  }

  it('токен не попадает в ответ, ответ постоянный', async () => {
    app = buildApp();
    app.get('/token', async () => {
      throw tokenErrorWithBrokenStatusCode();
    });

    const response = await app.inject({ method: 'GET', url: '/token' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(response.body).not.toContain('AAFakeHandlerToken_only-1');
    expect(response.body).not.toContain('123456789');
    expectSecurityHeaders(response.headers);
  });

  it('токен не попадает и в журнал', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'trace', logStream: logs.stream });
    app.get('/token', async () => {
      throw tokenErrorWithBrokenStatusCode();
    });

    await app.inject({ method: 'GET', url: '/token' });

    expect(logs.text()).toContain('сбой в обработчике ошибок');
    expect(logs.text()).not.toContain('AAFakeHandlerToken_only-1');
  });
});
