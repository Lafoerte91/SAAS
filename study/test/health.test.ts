import { expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';

it('GET /health отвечает 200 и {"status":"ok"}', async () => {
  // подготовка
  const app = buildApp();

  // действие: inject «присылает» запрос прямо в сервер, без сети и порта
  const response = await app.inject({ method: 'GET', url: '/health' });

  // проверка
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ status: 'ok' });
  await app.close();
});
