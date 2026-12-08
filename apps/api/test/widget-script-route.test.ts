import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { defaultWidgetScriptFile } from '../src/modules/widget/script-route.ts';

// TASK-023: сервер раздаёт собранный скрипт виджета по адресу /api/widget.js.

const CABINET = 'https://cabinet.example.test';
const SCRIPT = '(function(){/* виджет */})();\n';

let folder: string;
let opened: FastifyInstance[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'widget-script-'));
  await writeFile(join(folder, 'widget.js'), SCRIPT, 'utf8');
});

afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

function newApp(widgetScriptFile: string): FastifyInstance {
  const app = buildApp({
    cabinet: {
      url: CABINET,
      origins: [CABINET],
      serviceName: 'Тест',
      mailer: new MemoryMailer(),
      widgetScriptFile,
    },
  });
  opened.push(app);
  return app;
}

describe('GET /api/widget.js', () => {
  it('отдаёт файл сборки как JavaScript с коротким кешем', async () => {
    const response = await newApp(join(folder, 'widget.js')).inject({
      method: 'GET',
      url: '/api/widget.js',
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(SCRIPT);
    expect(response.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(response.headers['cache-control']).toBe('public, max-age=300');
    // Скрипт подключается тегом <script> с любого сайта: CORS ему не нужен,
    // а заголовок, запрещающий чужим сайтам загрузку, сломал бы виджет.
    expect(response.headers['cross-origin-resource-policy']).toBeUndefined();
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  it('без cookie: даже если браузер прислал cookie кабинета, в ответе Set-Cookie нет', async () => {
    const response = await newApp(join(folder, 'widget.js')).inject({
      method: 'GET',
      url: '/api/widget.js',
      headers: { cookie: '__Host-session=abc', origin: 'https://site.ru' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it('файла сборки нет: 404 с обычным видом ошибки, не 500', async () => {
    const response = await newApp(join(folder, 'missing.js')).inject({
      method: 'GET',
      url: '/api/widget.js',
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('по умолчанию берёт файл сборки apps/widget/dist/widget.js', () => {
    expect(defaultWidgetScriptFile.replaceAll('\\', '/')).toMatch(
      /\/apps\/widget\/dist\/widget\.js$/,
    );
  });
});
