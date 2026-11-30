import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';

type Case = { name: string; method: 'GET' | 'POST'; url: string; expectedStatus: number };

// Заголовки должны быть на всех ответах: успешных, 404, 400 и 500.
const cases: Case[] = [
  { name: 'успешный ответ', method: 'GET', url: '/health', expectedStatus: 200 },
  { name: 'ответ 404', method: 'GET', url: '/no-such-route', expectedStatus: 404 },
  { name: 'ответ 400', method: 'POST', url: '/echo', expectedStatus: 400 },
  { name: 'ответ 500', method: 'GET', url: '/boom', expectedStatus: 500 },
];

describe('заголовки безопасности', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  function appWithTestRoutes(): FastifyInstance {
    const instance = buildApp();
    instance.post('/echo', async () => ({ ok: true }));
    instance.get('/boom', async () => {
      throw new Error('boom');
    });
    return instance;
  }

  it.each(cases)('$name', async ({ method, url, expectedStatus }) => {
    app = appWithTestRoutes();

    let response;
    if (method === 'POST') {
      // Для POST /echo: неверный JSON даёт ответ 400.
      response = await app.inject({
        method,
        url,
        headers: { 'content-type': 'application/json' },
        payload: '{bad',
      });
    } else {
      response = await app.inject({ method, url });
    }

    expect(response.statusCode).toBe(expectedStatus);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['strict-transport-security']).toMatch(/^max-age=\d+/);
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(response.headers['content-security-policy']).toContain("default-src 'none'");
  });
});
