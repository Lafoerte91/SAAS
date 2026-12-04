import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { captureLogs } from './helpers/log-capture.ts';

// TASK-014, хвост TASK-010 (docs/security/TASK-010.md, раздел 4): если запись о сбое
// обработчика ошибок не удалась, вторая попытка пишет запись без проблемного объекта,
// а если и она не удалась, в stderr уходит одна постоянная строка.

const LEAK_MARKER = 'FALLBACK-LEAK-MARKER';
const FALLBACK_MESSAGE = 'сбой в обработчике ошибок, ошибку прочитать не удалось';
const STDERR_LINE = 'Сбой в обработчике ошибок: журнал недоступен\n';

// Ошибка, на которой падает сам обработчик: геттер statusCode бросает thrownByGetter.
function errorWithBrokenStatusCode(thrownByGetter: unknown): object {
  return {
    get statusCode(): number {
      throw thrownByGetter;
    },
  };
}

// Объект, который pino не может прочитать: геттер message бросает.
function unreadableObject(): object {
  return {
    get message(): string {
      throw new Error(LEAK_MARKER);
    },
  };
}

describe('запасная запись в журнал при сбое обработчика ошибок', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
  });

  it('pino не может прочитать брошенное: вторая запись без объекта, stderr не нужен', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    app.get('/broken', async () => {
      throw errorWithBrokenStatusCode(unreadableObject());
    });

    const response = await app.inject({ method: 'GET', url: '/broken' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(logs.text()).toContain(FALLBACK_MESSAGE);
    expect(logs.text()).not.toContain(LEAK_MARKER);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('журнал бросает на любой записи: одна постоянная строка в stderr', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stream = {
      write(): void {
        throw new Error(LEAK_MARKER);
      },
    };
    app = buildApp({ logLevel: 'error', logStream: stream });
    app.get('/broken', async () => {
      throw errorWithBrokenStatusCode(new Error(LEAK_MARKER));
    });

    const response = await app.inject({ method: 'GET', url: '/broken' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith(STDERR_LINE);
  });

  it('и stderr бросает: клиент всё равно получает 500 internal_error', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => {
      throw new Error(LEAK_MARKER);
    });
    const stream = {
      write(): void {
        throw new Error(LEAK_MARKER);
      },
    };
    app = buildApp({ logLevel: 'error', logStream: stream });
    app.get('/broken', async () => {
      throw errorWithBrokenStatusCode(new Error(LEAK_MARKER));
    });

    const response = await app.inject({ method: 'GET', url: '/broken' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(response.body).not.toContain(LEAK_MARKER);
  });
});
