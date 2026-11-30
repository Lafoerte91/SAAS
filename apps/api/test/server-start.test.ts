import { execFile, spawn } from 'node:child_process';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { healthResponseSchema } from '@saas/shared';

const serverFile = fileURLToPath(new URL('../src/server.ts', import.meta.url));

type RunResult = { exitCode: number | null; stdout: string; stderr: string };

// Запускает файл сервера отдельным процессом и ждёт его завершения.
function runServer(env: Record<string, string>): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', serverFile],
      { env: { ...process.env, ...env }, timeout: 25_000 },
      (_error, stdout, stderr) => {
        resolve({ exitCode: child.exitCode, stdout, stderr });
      },
    );
  });
}

// Находит свободный порт: открываем порт 0 (система выдаёт свободный) и сразу закрываем.
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

describe('запуск сервера с неверными настройками', () => {
  // Первый запуск tsx на холодном диске бывает долгим (больше 5 секунд по умолчанию).
  it('не стартует: код выхода 1 и понятная ошибка про PORT', { timeout: 30_000 }, async () => {
    // Запускаем настоящий файл сервера: так проверяется именно поведение при старте.
    const result = await runServer({ PORT: 'abc' });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Неверные настройки сервера');
    expect(result.stderr).toContain('PORT');
  });

  it('HOST из пробелов: код выхода 1 и ошибка про HOST', { timeout: 30_000 }, async () => {
    const result = await runServer({ HOST: '   ' });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Неверные настройки сервера');
    expect(result.stderr).toContain('HOST');
  });

  it('ошибка настроек печатается без стека вызовов', { timeout: 30_000 }, async () => {
    const result = await runServer({ PORT: 'abc' });

    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  it(
    'HOST — адрес, которого нет на машине: код выхода 1, процесс не висит',
    { timeout: 30_000 },
    async () => {
      // 203.0.113.1 — документационный адрес (TEST-NET-3), на машине его нет.
      // Это IP-адрес, поэтому DNS-запросов в сеть не будет.
      const port = await findFreePort();
      const result = await runServer({ HOST: '203.0.113.1', PORT: String(port) });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Сервер не запустился');
    },
  );
});

describe('запуск сервера на занятом порту', () => {
  let blocker: Server | undefined;

  afterEach(async () => {
    await new Promise<void>((resolve) => (blocker ? blocker.close(() => resolve()) : resolve()));
    blocker = undefined;
  });

  it('код выхода 1 и сообщение о сбое запуска', { timeout: 30_000 }, async () => {
    const port = await findFreePort();
    blocker = createServer();
    await new Promise<void>((resolve) => blocker?.listen(port, '127.0.0.1', resolve));

    const result = await runServer({ HOST: '127.0.0.1', PORT: String(port) });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Сервер не запустился');
  });

  it(
    'сбой запуска: в stderr короткая строка без стека, полная ошибка в журнале',
    { timeout: 30_000 },
    async () => {
      const port = await findFreePort();
      blocker = createServer();
      await new Promise<void>((resolve) => blocker?.listen(port, '127.0.0.1', resolve));

      const result = await runServer({ HOST: '127.0.0.1', PORT: String(port), LOG_LEVEL: 'info' });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('EADDRINUSE');
      expect(result.stderr).not.toMatch(/\n\s+at /);
      // Журнал pino пишет в stdout строки JSON; в записи о сбое есть стек.
      expect(result.stdout).toContain('сервер не запустился');
      expect(result.stdout).toContain('"stack"');
    },
  );
});

describe('запуск сервера с верными настройками', () => {
  it('открывает порт и отвечает на GET /health', { timeout: 30_000 }, async () => {
    const port = await findFreePort();
    const child = spawn(process.execPath, ['--import', 'tsx', serverFile], {
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
    });

    try {
      // Ждём строку о запуске в stdout.
      await new Promise<void>((resolve, reject) => {
        let output = '';
        child.stdout.on('data', (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes('Сервер запущен')) resolve();
        });
        child.once('exit', (code) => reject(new Error(`сервер завершился с кодом ${code}`)));
      });

      // Запрос к локальному серверу на этой же машине, не во внешнюю сеть.
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(healthResponseSchema.parse(body)).toEqual({ status: 'ok' });
    } finally {
      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
      child.kill();
      await exited;
    }
  });
});
