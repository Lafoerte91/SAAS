import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { z } from 'zod';
import { buildApp } from '../src/app.ts';
import { captureLogs } from './helpers/log-capture.ts';

// Ошибки разбора адреса Fastify отдаёт сам, до обработчика ошибок и хуков.
// Без опции frameworkErrors в ответе был адрес запроса и не было заголовков безопасности.

function expectSecurityHeaders(response: LightMyRequestResponse): void {
  expect(response.headers['x-content-type-options']).toBe('nosniff');
  expect(response.headers['referrer-policy']).toBe('no-referrer');
  expect(response.headers['strict-transport-security']).toMatch(/^max-age=\d+/);
  expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
}

describe('ошибки разбора адреса (frameworkErrors)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('неверный %-код в адресе: 400, постоянное тело, адреса в ответе нет', async () => {
    app = buildApp();

    const response = await app.inject({ method: 'GET', url: '/%zz' });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'bad_request' });
    expect(response.body).not.toContain('%zz');
    expect(response.body).not.toContain('FST_');
    expectSecurityHeaders(response);
  });

  it('параметр маршрута длиннее 100 символов: 414, постоянное тело, адреса нет', async () => {
    app = buildApp();
    app.get('/sites/:id', async () => ({ ok: true }));

    const response = await app.inject({
      method: 'GET',
      url: '/sites/' + 'A'.repeat(101) + '%3Cb%3E',
    });

    expect(response.statusCode).toBe(414);
    expect(response.json()).toEqual({ error: 'bad_request' });
    expect(response.body).not.toContain('AAAA');
    expect(response.body).not.toContain('<b>');
    expect(response.body).not.toContain('FST_');
    expectSecurityHeaders(response);
  });

  it('ошибка разбора адреса пишется в журнал кодом, без адреса', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });

    await app.inject({ method: 'GET', url: '/%zz' });

    expect(logs.text()).toContain('FST_ERR_BAD_URL');
    expect(logs.text()).not.toContain('is not a valid url component');
  });
});

describe('сбой асинхронного ограничения маршрута (FST_ERR_ASYNC_CONSTRAINT)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  // Своя асинхронная стратегия ограничений (Routes.md, «Asynchronous Custom Constraints»),
  // которая всегда сообщает об ошибке. Так Fastify вызывает frameworkErrors
  // с FST_ERR_ASYNC_CONSTRAINT.
  function appWithFailingConstraint(logs?: ReturnType<typeof captureLogs>): FastifyInstance {
    const instance = buildApp(logs ? { logLevel: 'info', logStream: logs.stream } : {});
    const handlers = new Map<string, unknown>();
    const failingStrategy = {
      name: 'failing',
      storage: () => ({
        get: (value: string) => handlers.get(value) ?? null,
        set: (value: string, store: unknown) => {
          handlers.set(value, store);
        },
      }),
      // Третий аргумент done делает стратегию асинхронной (так её различает find-my-way).
      deriveConstraint: (_req: unknown, _ctx: unknown, done: (error: Error | null) => void) => {
        done(new Error('constraint storage is down'));
      },
      mustMatchWhenDerived: true,
    };
    // Приведение типа: в описании типов find-my-way есть только синхронная форма
    // deriveConstraint (два аргумента), хотя асинхронную документация Fastify описывает.
    type Strategy = Parameters<typeof instance.addConstraintStrategy>[0];
    instance.addConstraintStrategy(failingStrategy as unknown as Strategy);
    instance.get('/limited', { constraints: { failing: 'yes' } }, async () => ({ ok: true }));
    return instance;
  }

  it('500 internal_error: это сбой сервера, а не ошибка клиента', async () => {
    app = appWithFailingConstraint();

    const response = await app.inject({ method: 'GET', url: '/limited' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(response.body).not.toContain('FST_');
    expectSecurityHeaders(response);
  });

  it('ошибка пишется в журнал уровнем error с кодом и стеком', async () => {
    const logs = captureLogs();
    app = appWithFailingConstraint(logs);

    await app.inject({ method: 'GET', url: '/limited' });

    const errorEntry = logs.lines
      .map((line) =>
        z
          .looseObject({
            level: z.number(),
            err: z.object({ code: z.string(), stack: z.string() }).optional(),
          })
          .parse(JSON.parse(line)),
      )
      .find((entry) => entry.level === 50);
    expect(errorEntry?.err?.code).toBe('FST_ERR_ASYNC_CONSTRAINT');
    expect(errorEntry?.err?.stack).toMatch(/\n\s+at /);
  });
});

describe('tester: ошибки разбора адреса, граничные случаи', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  // Разные виды битого %-кода: одинокий «%», битый код в середине пути,
  // байты, которые не складываются в UTF-8.
  it.each(['/%', '/%zz/health', '/a%ff%fe'])(
    'битый адрес %s: 400, постоянное тело, четыре заголовка',
    async (url) => {
      app = buildApp();

      const response = await app.inject({ method: 'GET', url });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: 'bad_request' });
      expect(response.body).not.toContain('FST_');
      expect(response.body).not.toContain('%');
      expectSecurityHeaders(response);
    },
  );

  it('параметр маршрута ровно 100 символов проходит', async () => {
    app = buildApp();
    app.get('/sites/:id', async (request) => {
      const params = z.object({ id: z.string() }).parse(request.params);
      return { length: params.id.length };
    });

    const response = await app.inject({ method: 'GET', url: '/sites/' + 'A'.repeat(100) });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ length: 100 });
  });

  it('параметр маршрута 101 символ: 414, постоянное тело, заголовки', async () => {
    app = buildApp();
    app.get('/sites/:id', async () => ({ ok: true }));

    const response = await app.inject({ method: 'GET', url: '/sites/' + 'A'.repeat(101) });

    expect(response.statusCode).toBe(414);
    expect(response.json()).toEqual({ error: 'bad_request' });
    expect(response.body).not.toContain('AAAA');
    expectSecurityHeaders(response);
  });

  it('битый адрес со строкой параметров: секрета из адреса нет ни в ответе, ни в журнале', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'trace', logStream: logs.stream });

    const response = await app.inject({ method: 'GET', url: '/%zz?token=BADURL_SECRET' });

    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('BADURL_SECRET');
    expect(logs.lines.length).toBeGreaterThan(0);
    expect(logs.text()).not.toContain('BADURL_SECRET');
  });
});
