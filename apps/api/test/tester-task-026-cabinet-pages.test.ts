import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.ts';
import { CabinetBuildMissingError, loadCabinetFiles } from '../src/cabinet-pages.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';

// tester, TASK-026: раздача собранного кабинета сервером.
// Обход пути, адреса /api, /health и скрипт виджета, кеш, заголовки страниц, HEAD и POST,
// поведение без сборки. Сборка: временная папка, рядом с ней «секретные» файлы,
// которые не должен отдать никакой адрес.

const CABINET = 'https://cabinet.example.test';
const INDEX = '<!doctype html><html><body><div id="app"></div></body></html>';
const SCRIPT = 'console.log("кабинет-026");';
const SECRET = 'СЕКРЕТ-ВНЕ-СБОРКИ-026';
const NESTED_SECRET = 'СЕКРЕТ-В-СОСЕДНЕЙ-ПАПКЕ-026';
const WIDGET = '(function(){/*виджет-026*/})();';

const CABINET_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; " +
  "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const API_CSP = "default-src 'none'; frame-ancestors 'none'";

let root: string;
let dist: string;
let opened: FastifyInstance[] = [];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'tester-026-cabinet-'));
  dist = join(root, 'dist');
  await mkdir(join(dist, 'assets'), { recursive: true });
  await writeFile(join(dist, 'index.html'), INDEX, 'utf8');
  await writeFile(join(dist, 'assets', 'index-Zz99.js'), SCRIPT, 'utf8');
  await writeFile(join(dist, 'robots.txt'), 'User-agent: *', 'utf8');
  await writeFile(join(root, 'secret.txt'), SECRET, 'utf8');
  await writeFile(join(root, '.env'), SECRET, 'utf8');
  // Соседняя папка с именем, начинающимся так же, как папка сборки.
  await mkdir(join(root, 'dist-old'), { recursive: true });
  await writeFile(join(root, 'dist-old', 'secret.txt'), NESTED_SECRET, 'utf8');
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

function expectNothingOutside(response: LightMyRequestResponse): void {
  expect(response.statusCode).toBeLessThan(500);
  expect(response.body).not.toContain(SECRET);
  expect(response.body).not.toContain(NESTED_SECRET);
}

function expectPageHeaders(headers: Record<string, unknown>): void {
  expect(headers['content-security-policy']).toBe(CABINET_CSP);
  expect(headers['x-frame-options']).toBe('DENY');
  expect(headers['referrer-policy']).toBe('no-referrer');
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['strict-transport-security']).toMatch(/^max-age=\d{7,}/);
}

describe('tester-task-026: обход пути', () => {
  it.each([
    '/../secret.txt',
    '/../../secret.txt',
    '/assets/../../secret.txt',
    '/assets/../../../secret.txt',
    '/%2e%2e/secret.txt',
    '/%2E%2E/secret.txt',
    '/%2e%2e%2fsecret.txt',
    '/assets/%2e%2e/%2e%2e/secret.txt',
    '/.%2e/secret.txt',
    '/%252e%252e/secret.txt',
    '/..%5csecret.txt',
    '/assets/..%5c..%5csecret.txt',
    '/%5c..%5csecret.txt',
    '/..\\secret.txt',
    '//secret.txt',
    '//../secret.txt',
    '///etc/passwd',
    '/../.env',
    '/.env',
    '/%2e%2e/.env',
    '/../dist-old/secret.txt',
    '/%2e%2e/dist-old/secret.txt',
    '/assets/index-Zz99.js%00.txt',
    '/secret.txt%00',
    '/%00/../secret.txt',
    '/index.html%00',
  ])('%s: ничего вне сборки, не 500', async (url) => {
    const response = await (await newApp()).inject({ method: 'GET', url });

    expectNothingOutside(response);
  });

  it('очень длинный путь (16 КБ): не 500, ничего вне сборки', async () => {
    const url = '/' + '../'.repeat(5000) + 'secret.txt';

    const response = await (await newApp()).inject({ method: 'GET', url });

    expectNothingOutside(response);
  });

  it('очень длинный путь кабинета без точки: не 500', async () => {
    const response = await (
      await newApp()
    ).inject({ method: 'GET', url: '/chats/' + 'a'.repeat(10_000) });

    expect(response.statusCode).toBeLessThan(500);
  });

  it('абсолютный путь системы в адресе: не отдаёт файл с диска', async () => {
    const encoded = encodeURIComponent(join(root, 'secret.txt'));

    const response = await (await newApp()).inject({ method: 'GET', url: `/${encoded}` });

    expectNothingOutside(response);
  });

  it('файл, появившийся в папке сборки после запуска, не отдаётся (список читается один раз)', async () => {
    const app = await newApp();
    await writeFile(join(dist, 'late.txt'), SECRET, 'utf8');
    try {
      const response = await app.inject({ method: 'GET', url: '/late.txt' });

      expect(response.statusCode).toBe(404);
      expectNothingOutside(response);
    } finally {
      await rm(join(dist, 'late.txt'), { force: true });
    }
  });
});

describe('tester-task-026: адреса сервера не перехвачены', () => {
  it.each([
    '/api/несуществующее',
    '/api/%D0%BD%D0%B5%D1%82',
    '/api/x.js',
    '/api/assets/index-Zz99.js',
  ])('GET %s: 404 JSON, не index.html', async (url) => {
    const response = await (await newApp()).inject({ method: 'GET', url });

    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.body).not.toContain('<html');
    expect(response.headers['content-security-policy']).toBe(API_CSP);
  });

  it('GET /api?x=1: 404 JSON', async () => {
    const response = await (await newApp()).inject({ method: 'GET', url: '/api?x=1' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
  });

  it('/apiary (не /api/): это адрес кабинета, index.html', async () => {
    const response = await (await newApp()).inject({ method: 'GET', url: '/apiary' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(INDEX);
  });

  it('/health: JSON со строгими заголовками API', async () => {
    const response = await (await newApp()).inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    expect(response.headers['content-security-policy']).toBe(API_CSP);
    expect(response.headers['x-frame-options']).toBeUndefined();
  });

  it('/health?x=1 и HEAD /health: не страница кабинета', async () => {
    const app = await newApp();
    const query = await app.inject({ method: 'GET', url: '/health?x=1' });
    const head = await app.inject({ method: 'HEAD', url: '/health' });

    expect(query.json()).toEqual({ status: 'ok' });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-security-policy']).toBe(API_CSP);
  });

  it('/api/widget.js: скрипт виджета, его кеш и тип, без политики страниц кабинета', async () => {
    const response = await (await newApp()).inject({ method: 'GET', url: '/api/widget.js?v=2' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(WIDGET);
    expect(response.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(response.headers['cache-control']).toBe('public, max-age=300');
    expect(response.headers['x-frame-options']).toBeUndefined();
    expect(response.headers['content-security-policy']).not.toBe(CABINET_CSP);
  });
});

describe('tester-task-026: кеш и заголовки страниц', () => {
  it.each(['/settings/bots', '/chats/abc/def', '/неизвестно', '/a.b/c', '/login/'])(
    'неизвестный путь кабинета %s: index.html, no-cache, заголовки страниц',
    async (url) => {
      const response = await (await newApp()).inject({ method: 'GET', url });

      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(INDEX);
      expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(response.headers['cache-control']).toBe('no-cache');
      expectPageHeaders(response.headers);
    },
  );

  it('файл с хешем: долгий кеш immutable и заголовки страниц', async () => {
    const response = await (await newApp()).inject({ method: 'GET', url: '/assets/index-Zz99.js' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(SCRIPT);
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expectPageHeaders(response.headers);
  });

  it('файл с хешем и параметром ?v=: тот же файл и долгий кеш', async () => {
    const response = await (
      await newApp()
    ).inject({ method: 'GET', url: '/assets/index-Zz99.js?v=1' });

    expect(response.body).toBe(SCRIPT);
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('нет файла в assets: 404 без долгого кеша (иначе браузер запомнит ошибку на год)', async () => {
    const response = await (await newApp()).inject({ method: 'GET', url: '/assets/index-NOPE.js' });

    expect(response.statusCode).toBe(404);
    expect(String(response.headers['cache-control'] ?? '')).not.toMatch(
      /immutable|max-age=31536000/,
    );
  });

  it('файл в корне сборки (robots.txt): no-cache, свой тип', async () => {
    const response = await (await newApp()).inject({ method: 'GET', url: '/robots.txt' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-cache');
  });

  it('страница кабинета без cookie не ставит cookie', async () => {
    const response = await (await newApp()).inject({ method: 'GET', url: '/' });

    expect(response.headers['set-cookie']).toBeUndefined();
  });
});

describe('tester-task-026: HEAD и другие методы', () => {
  it('HEAD /chats/1: 200, без тела, no-cache и заголовки страницы', async () => {
    const response = await (await newApp()).inject({ method: 'HEAD', url: '/chats/1' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('');
    expect(response.headers['cache-control']).toBe('no-cache');
    expectPageHeaders(response.headers);
  });

  it('HEAD файла с хешем: долгий кеш, без тела', async () => {
    const response = await (
      await newApp()
    ).inject({ method: 'HEAD', url: '/assets/index-Zz99.js' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('');
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('HEAD /../secret.txt: ничего вне сборки', async () => {
    const response = await (await newApp()).inject({ method: 'HEAD', url: '/../secret.txt' });

    expect(response.statusCode).toBeLessThan(500);
    expect(response.body).toBe('');
  });

  it.each(['POST', 'PUT', 'DELETE', 'PATCH'] as const)(
    '%s на путь кабинета: 404 JSON, страница не отдаётся',
    async (method) => {
      const response = await (
        await newApp()
      ).inject({ method, url: '/settings', headers: { origin: CABINET } });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'not_found' });
      expect(response.body).not.toContain('<html');
    },
  );

  it('POST на файл сборки: 404, файл не отдаётся', async () => {
    const response = await (
      await newApp()
    ).inject({ method: 'POST', url: '/assets/index-Zz99.js', headers: { origin: CABINET } });

    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain(SCRIPT);
  });
});

describe('tester-task-026: нет сборки', () => {
  it('нет папки: понятная ошибка с путём и командой сборки', async () => {
    const missing = join(root, 'нет-такой-папки');

    const error = await loadCabinetFiles(missing).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CabinetBuildMissingError);
    expect((error as Error).message).toContain(missing);
    expect((error as Error).message).toContain('npm run build --workspace apps/cabinet');
  });

  it('вместо папки файл: та же понятная ошибка', async () => {
    await expect(loadCabinetFiles(join(root, 'secret.txt'))).rejects.toThrow(
      CabinetBuildMissingError,
    );
  });

  it('index.html только во вложенной папке: сборка не найдена', async () => {
    const nested = join(root, 'nested-build');
    await mkdir(join(nested, 'sub'), { recursive: true });
    await writeFile(join(nested, 'sub', 'index.html'), INDEX, 'utf8');

    await expect(loadCabinetFiles(nested)).rejects.toThrow(CabinetBuildMissingError);
  });

  it('без cabinetFiles: адрес кабинета 404 JSON, а не 500', async () => {
    const app = buildApp({
      cabinet: {
        url: CABINET,
        origins: [CABINET],
        serviceName: 'Тест',
        mailer: new MemoryMailer(),
      },
    });
    opened.push(app);

    const response = await app.inject({ method: 'GET', url: '/chats' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
  });
});
