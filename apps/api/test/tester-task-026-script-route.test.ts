import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.ts';
import {
  createScriptReader,
  registerWidgetScriptRoute,
  type ScriptFileSystem,
} from '../src/modules/widget/script-route.ts';

// tester, TASK-026: скрипт виджета с копией в памяти. Новая сборка (файл на диске сменился)
// отдаётся без перезапуска сервера, заголовки ответа те же, что до кеша в памяти (TASK-023).
// Файл: временная папка; маршрут на отдельном приложении без кабинета.

const PATH = '/api/widget.js';
let dir: string;
let opened: FastifyInstance[] = [];
let fileCounter = 0;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tester-026-widget-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

async function scriptFile(content: string, mtimeSeconds: number): Promise<string> {
  fileCounter += 1;
  const file = join(dir, `widget-${fileCounter}.js`);
  await writeFile(file, content, 'utf8');
  await utimes(file, mtimeSeconds, mtimeSeconds);
  return file;
}

async function replace(file: string, content: string, mtimeSeconds: number): Promise<void> {
  await writeFile(file, content, 'utf8');
  await utimes(file, mtimeSeconds, mtimeSeconds);
}

function appFor(file: string): FastifyInstance {
  const app = buildApp();
  registerWidgetScriptRoute(app, PATH, file);
  opened.push(app);
  return app;
}

function expectScriptHeaders(response: LightMyRequestResponse): void {
  expect(response.headers['content-type']).toBe('text/javascript; charset=utf-8');
  expect(response.headers['cache-control']).toBe('public, max-age=300');
  expect(response.headers['set-cookie']).toBeUndefined();
  expect(response.headers['access-control-allow-origin']).toBeUndefined();
  expect(response.headers['x-frame-options']).toBeUndefined();
}

describe('tester-task-026: маршрут скрипта виджета с копией в памяти', () => {
  it('новая сборка подхватывается без перезапуска, заголовки прежние', async () => {
    const file = await scriptFile('/*v1*/', 1_700_000_000);
    const app = appFor(file);

    const first = await app.inject({ method: 'GET', url: PATH });
    await replace(file, '/*v2 новая сборка*/', 1_700_000_100);
    const second = await app.inject({ method: 'GET', url: PATH });

    expect(first.body).toBe('/*v1*/');
    expect(second.body).toBe('/*v2 новая сборка*/');
    expectScriptHeaders(first);
    expectScriptHeaders(second);
    // Набор заголовков (кроме длины и даты) не изменился.
    const names = (response: LightMyRequestResponse) =>
      Object.keys(response.headers)
        .filter((name) => !['content-length', 'date'].includes(name))
        .sort();
    expect(names(second)).toEqual(names(first));
    expect(second.headers['content-length']).toBe(String(Buffer.byteLength('/*v2 новая сборка*/')));
  });

  it('сборку вернули на старое время изменения (откат): отдаётся откатанный файл', async () => {
    const file = await scriptFile('/*v2*/', 1_700_000_200);
    const app = appFor(file);
    await app.inject({ method: 'GET', url: PATH });

    await replace(file, '/*v1 откат*/', 1_700_000_100);
    const response = await app.inject({ method: 'GET', url: PATH });

    expect(response.body).toBe('/*v1 откат*/');
  });

  it('файл удалили: 404 no-store; положили снова: 200 с прежними заголовками', async () => {
    const file = await scriptFile('/*v1*/', 1_700_000_300);
    const app = appFor(file);
    expect((await app.inject({ method: 'GET', url: PATH })).statusCode).toBe(200);

    await rm(file);
    const missing = await app.inject({ method: 'GET', url: PATH });
    await replace(file, '/*v3*/', 1_700_000_400);
    const back = await app.inject({ method: 'GET', url: PATH });

    expect(missing.statusCode).toBe(404);
    expect(missing.headers['cache-control']).toBe('no-store');
    expect(missing.json()).toEqual({ error: 'not_found' });
    expect(back.statusCode).toBe(200);
    expect(back.body).toBe('/*v3*/');
    expectScriptHeaders(back);
  });

  it('HEAD: заголовки скрипта, без тела', async () => {
    const app = appFor(await scriptFile('/*v1*/', 1_700_000_500));

    const response = await app.inject({ method: 'HEAD', url: PATH });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('');
    expectScriptHeaders(response);
  });

  it('пустой файл сборки: 200 с пустым телом, не 404 и не 500', async () => {
    const app = appFor(await scriptFile('', 1_700_000_600));

    const response = await app.inject({ method: 'GET', url: PATH });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('');
  });

  it('100 одновременных запросов к неизменному файлу: все 200 с одним телом', async () => {
    const app = appFor(await scriptFile('/*один*/', 1_700_000_700));

    const responses = await Promise.all(
      Array.from({ length: 100 }, () => app.inject({ method: 'GET', url: PATH })),
    );

    expect(new Set(responses.map((r) => r.statusCode))).toEqual(new Set([200]));
    expect(new Set(responses.map((r) => r.body))).toEqual(new Set(['/*один*/']));
  });
});

describe('tester-task-026: createScriptReader', () => {
  it('ошибка чтения после успешного stat уходит дальше, следующая попытка читает заново', async () => {
    let failRead = true;
    const fs: ScriptFileSystem = {
      stat: vi.fn(async () => ({ mtimeMs: 1 })),
      readFile: vi.fn(async () => {
        if (failRead) {
          throw Object.assign(new Error('сбой диска'), { code: 'EIO' });
        }
        return Buffer.from('ok');
      }),
    };
    const read = createScriptReader('/dist/widget.js', fs);

    await expect(read()).rejects.toThrow('сбой диска');
    failRead = false;

    expect((await read())?.toString()).toBe('ok');
  });

  it('файл исчез между stat и чтением (ENOENT при чтении): undefined, а не 500', async () => {
    const fs: ScriptFileSystem = {
      stat: vi.fn(async () => ({ mtimeMs: 1 })),
      readFile: vi.fn(async () => {
        throw Object.assign(new Error('нет файла'), { code: 'ENOENT' });
      }),
    };

    expect(await createScriptReader('/dist/widget.js', fs)()).toBeUndefined();
  });

  it('каждый запрос проверяет время изменения (stat), но читает файл только при смене', async () => {
    let mtimeMs = 1;
    const fs: ScriptFileSystem = {
      stat: vi.fn(async () => ({ mtimeMs })),
      readFile: vi.fn(async () => Buffer.from(`v${mtimeMs}`)),
    };
    const read = createScriptReader('/dist/widget.js', fs);

    await read();
    await read();
    mtimeMs = 2;
    await read();
    await read();

    expect(fs.stat).toHaveBeenCalledTimes(4);
    expect(fs.readFile).toHaveBeenCalledTimes(2);
  });
});
