import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { healthResponseSchema } from '@saas/shared';
import { buildApp } from '../src/app.ts';

describe('GET /health', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('отвечает 200 и { status: "ok" }', async () => {
    app = buildApp();

    // inject: запрос к серверу без открытия настоящего порта.
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    const body: unknown = response.json();
    expect(healthResponseSchema.parse(body)).toEqual({ status: 'ok' });
  });

  it('отвечает в формате JSON', async () => {
    app = buildApp();

    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.headers['content-type']).toMatch(/^application\/json/);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    '%s /health не обрабатывается: 404 без { status: "ok" }',
    async (method) => {
      app = buildApp();

      const response = await app.inject({ method, url: '/health' });

      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('"status":"ok"');
    },
  );
});

describe('неизвестный маршрут', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('отвечает 404', async () => {
    app = buildApp();

    const response = await app.inject({ method: 'GET', url: '/no-such-route' });

    expect(response.statusCode).toBe(404);
  });

  it('не раскрывает внутренности: нет стека, путей к файлам и версии сервера', async () => {
    app = buildApp();

    const response = await app.inject({ method: 'GET', url: '/no-such-route' });

    expect(response.body).not.toMatch(/stack/i);
    expect(response.body).not.toMatch(/node_modules|[A-Za-z]:\|\/src\//);
    expect(response.body).not.toMatch(/\.ts\b/);
    expect(response.headers['x-powered-by']).toBeUndefined();
  });
});
