import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { CabinetBuildMissingError, loadCabinetFiles } from '../src/cabinet-pages.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';

// TASK-026: на боевом сервере собранный кабинет (apps/cabinet/dist) раздаёт сам сервер:
// index.html на все адреса кабинета, файлы сборки с долгим кешем, заголовки безопасности
// страниц. Адреса /api и скрипт виджета эти заголовки не получают.

const CABINET = 'https://cabinet.example.test';
const INDEX =
  '<!doctype html><html><head><script type="module" crossorigin src="/assets/index-Ab12.js"></script></head><body><div id="app"></div></body></html>';
const SCRIPT = 'console.log("кабинет");';
const STYLE = 'body{color:red}';
const SECRET = 'секрет рядом со сборкой';
const WIDGET = '(function(){})();';

let root: string;
let dist: string;
let opened: FastifyInstance[] = [];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'cabinet-pages-'));
  dist = join(root, 'dist');
  await mkdir(join(dist, 'assets'), { recursive: true });
  await writeFile(join(dist, 'index.html'), INDEX, 'utf8');
  await writeFile(join(dist, 'assets', 'index-Ab12.js'), SCRIPT, 'utf8');
  await writeFile(join(dist, 'assets', 'index-Cd34.css'), STYLE, 'utf8');
  await writeFile(join(dist, 'favicon.svg'), '<svg/>', 'utf8');
  // Файл вне папки сборки: его нельзя получить никаким адресом.
  await writeFile(join(root, 'secret.txt'), SECRET, 'utf8');
  await writeFile(join(root, 'widget.js'), WIDGET, 'utf8');
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

async function newApp(): Promise<FastifyInstance> {
  const app = buildApp({
    cabinet: {
      url: CABINET,
      origins: [CABINET],
      serviceName: 'Тест',
      mailer: new MemoryMailer(),
      widgetScriptFile: join(root, 'widget.js'),
    },
    cabinetFiles: await loadCabinetFiles(dist),
  });
  opened.push(app);
  return app;
}

const CABINET_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; " +
  "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function expectPageHeaders(headers: Record<string, unknown>): void {
  expect(headers['content-security-policy']).toBe(CABINET_CSP);
  expect(headers['x-frame-options']).toBe('DENY');
  expect(headers['referrer-policy']).toBe('no-referrer');
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
}

describe('страницы кабинета', () => {
  it.each(['/', '/login', '/chats/7f1c2d3e', '/reset-password?token=abc', '/index.html'])(
    'GET %s: index.html без кеша, заголовки страницы',
    async (url) => {
      const response = await (await newApp()).inject({ method: 'GET', url });

      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(INDEX);
      expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(response.headers['cache-control']).toBe('no-cache');
      expectPageHeaders(response.headers);
    },
  );

  it('HEAD /login: те же заголовки, без тела', async () => {
    const response = await (await newApp()).inject({ method: 'HEAD', url: '/login' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('');
    expectPageHeaders(response.headers);
  });

  it('файл сборки с хешем в имени: свой тип и долгий кеш', async () => {
    const app = await newApp();
    const script = await app.inject({ method: 'GET', url: '/assets/index-Ab12.js' });
    const style = await app.inject({ method: 'GET', url: '/assets/index-Cd34.css' });

    expect(script.statusCode).toBe(200);
    expect(script.body).toBe(SCRIPT);
    expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(script.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expectPageHeaders(script.headers);
    expect(style.headers['content-type']).toBe('text/css; charset=utf-8');
    expect(style.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('файл в корне сборки без хеша: без долгого кеша', async () => {
    const response = await (await newApp()).inject({ method: 'GET', url: '/favicon.svg' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/svg+xml');
    expect(response.headers['cache-control']).toBe('no-cache');
  });

  it.each(['/assets/missing.js', '/missing.png'])(
    'нет такого файла (%s): 404, а не index.html',
    async (url) => {
      const response = await (await newApp()).inject({ method: 'GET', url });

      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('<html');
    },
  );

  it.each([
    '/../secret.txt',
    '/assets/../../secret.txt',
    '/%2e%2e/secret.txt',
    '/assets/..%2f..%2fsecret.txt',
    '/..%5csecret.txt',
  ])('файл вне сборки недоступен: %s', async (url) => {
    const response = await (await newApp()).inject({ method: 'GET', url });

    expect(response.body).not.toContain(SECRET);
  });

  it('POST на адрес кабинета: 404 JSON, страница не отдаётся', async () => {
    const response = await (
      await newApp()
    ).inject({
      method: 'POST',
      url: '/login',
      headers: { origin: CABINET },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
  });
});

describe('адреса сервера рядом с кабинетом', () => {
  it.each(['/api', '/api/', '/api/unknown', '/api/widget/unknown'])(
    'GET %s: 404 JSON со строгими заголовками API, не index.html',
    async (url) => {
      const response = await (await newApp()).inject({ method: 'GET', url });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'not_found' });
      expect(response.headers['content-security-policy']).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      );
    },
  );

  it('/health: прежний ответ JSON', async () => {
    const response = await (await newApp()).inject({ method: 'GET', url: '/health' });

    expect(response.json()).toEqual({ status: 'ok' });
    expect(response.headers['content-security-policy']).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
  });

  it('/api/widget.js: скрипт виджета без заголовков страниц кабинета', async () => {
    const response = await (await newApp()).inject({ method: 'GET', url: '/api/widget.js' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(WIDGET);
    expect(response.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(response.headers['cache-control']).toBe('public, max-age=300');
    // Скрипт грузится на чужих сайтах: запрет фреймов и политика страниц кабинета ему не нужны.
    expect(response.headers['x-frame-options']).toBeUndefined();
    expect(response.headers['content-security-policy']).not.toBe(CABINET_CSP);
  });

  it('без cabinetFiles сервер страниц не раздаёт (разработка: кабинет раздаёт Vite)', async () => {
    const app = buildApp();
    opened.push(app);

    const response = await app.inject({ method: 'GET', url: '/login' });

    expect(response.statusCode).toBe(404);
  });
});

describe('loadCabinetFiles', () => {
  it('нет index.html: понятная ошибка с командой сборки', async () => {
    const empty = join(root, 'empty');
    await mkdir(empty, { recursive: true });

    await expect(loadCabinetFiles(empty)).rejects.toThrow(CabinetBuildMissingError);
    await expect(loadCabinetFiles(empty)).rejects.toThrow(
      /npm run build --workspace apps\/cabinet/,
    );
  });

  it('нет папки сборки: та же ошибка', async () => {
    await expect(loadCabinetFiles(join(root, 'nope'))).rejects.toThrow(CabinetBuildMissingError);
  });
});

// Политика страниц (script-src 'self', style-src 'self') не пускает встроенные скрипты
// и стили. Vite переносит в сборку то, что написано в index.html кабинета, поэтому
// в исходном index.html не должно быть встроенного кода: только внешний модуль.
describe('index.html кабинета совместим с политикой страниц', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../../cabinet/index.html', import.meta.url)),
    'utf8',
  );

  it('скрипты только с src, без встроенного кода', () => {
    const scripts = source.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) {
      expect(tag).toMatch(/\ssrc=/);
    }
  });

  it('нет <style>, атрибутов style и обработчиков on...=', () => {
    expect(source).not.toMatch(/<style\b/i);
    expect(source).not.toMatch(/\sstyle=/i);
    expect(source).not.toMatch(/\son[a-z]+=/i);
  });
});
