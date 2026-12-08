import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';

// TASK-023, tester: раздача /api/widget.js на границах. HEAD, адрес с параметрами,
// заголовки, нет Set-Cookie ни в одном ответе, другие методы.

const CABINET = 'https://cabinet.example.test';
const SCRIPT = '(function(){/* виджет tester */})();\n';

let folder: string;
let opened: FastifyInstance[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'tester-widget-script-'));
  await writeFile(join(folder, 'widget.js'), SCRIPT, 'utf8');
});

afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

function newApp(file = join(folder, 'widget.js')): FastifyInstance {
  const app = buildApp({
    cabinet: {
      url: CABINET,
      origins: [CABINET],
      serviceName: 'Тест',
      mailer: new MemoryMailer(),
      widgetScriptFile: file,
    },
  });
  opened.push(app);
  return app;
}

function expectScriptHeaders(headers: Record<string, unknown>): void {
  expect(headers['content-type']).toBe('text/javascript; charset=utf-8');
  expect(headers['cache-control']).toBe('public, max-age=300');
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['set-cookie']).toBeUndefined();
  // Скрипт читает тег <script>: CORS с учётными данными ему не нужен.
  expect(headers['access-control-allow-credentials']).toBeUndefined();
}

describe('tester-task-023: /api/widget.js', () => {
  it('HEAD: 200, те же заголовки, без тела и без Set-Cookie', async () => {
    const response = await newApp().inject({ method: 'HEAD', url: '/api/widget.js' });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('');
    expectScriptHeaders(response.headers);
  });

  for (const query of [
    '?v=2',
    '?v=1.2.3&t=123',
    '?../../etc/passwd',
    '?%00',
    '?' + 'x'.repeat(2000),
  ]) {
    it(`адрес с параметрами ${query.slice(0, 20)}: тот же файл`, async () => {
      const response = await newApp().inject({ method: 'GET', url: `/api/widget.js${query}` });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(SCRIPT);
      expectScriptHeaders(response.headers);
    });
  }

  it('запрос с сайта клиента (Origin, Referer, cookie): ответ тот же, Set-Cookie нет', async () => {
    const response = await newApp().inject({
      method: 'GET',
      url: '/api/widget.js',
      headers: {
        origin: 'https://site.ru',
        referer: 'https://site.ru/catalog',
        cookie: '__Host-session=abc; other=1',
        'sec-fetch-dest': 'script',
        'sec-fetch-mode': 'no-cors',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(SCRIPT);
    expectScriptHeaders(response.headers);
  });

  it('файла нет: HEAD и GET 404 без Set-Cookie, не 500', async () => {
    const app = newApp(join(folder, 'missing.js'));
    for (const method of ['GET', 'HEAD'] as const) {
      const response = await app.inject({ method, url: '/api/widget.js?v=2' });
      expect(response.statusCode).toBe(404);
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(response.headers['cache-control']).toBe('no-store');
    }
  });

  it('файл появился после запуска: отдаётся без перезапуска', async () => {
    const file = join(folder, 'later.js');
    const app = newApp(file);
    expect((await app.inject({ method: 'GET', url: '/api/widget.js' })).statusCode).toBe(404);
    await writeFile(file, SCRIPT, 'utf8');
    const response = await app.inject({ method: 'GET', url: '/api/widget.js' });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(SCRIPT);
  });

  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH'] as const) {
    it(`${method}: не отдаёт и не меняет скрипт`, async () => {
      const response = await newApp().inject({ method, url: '/api/widget.js', payload: 'x' });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(response.statusCode).toBeLessThan(500);
      expect(response.body).not.toContain('виджет tester');
      expect(response.headers['set-cookie']).toBeUndefined();
    });
  }

  for (const url of [
    '/api/widget.js/',
    '/api/widget.js/../app.ts',
    '/api/WIDGET.JS',
    '/api/widget.jsx',
  ]) {
    it(`похожий адрес ${url}: не файл виджета`, async () => {
      const response = await newApp().inject({ method: 'GET', url });
      expect(response.body).not.toContain('виджет tester');
    });
  }
});
