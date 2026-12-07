import { execFile, spawn } from 'node:child_process';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { healthResponseSchema } from '@saas/shared';
import { buildApp } from '../src/app.ts';
import { startupFailureLine } from '../src/startup-error.ts';

const serverFile = fileURLToPath(new URL('../src/server.ts', import.meta.url));

// TASK-018: запуск сервера отдельным процессом (node + tsx) под нагрузкой полного прогона
// занимает десятки секунд, и семь таких запусков подряд не укладывались в предел времени.
// Отдельным процессом теперь проверяется только то, что без него не проверить: код выхода,
// stderr без стека, настоящий ответ на /health. Запусков три (по одному на каждый исход:
// неверные настройки, сбой listen, успешный старт), и идут они одновременно.
// Что именно неверно в настройках, проверяет config.test.ts (loadConfig без процесса),
// строку о сбое запуска проверяет startup-error.test.ts (startupFailureLine).

// Сколько ждём завершения процесса сервера. Почему 60 с, а не 25 с: под нагрузкой один
// холодный запуск tsx занимал больше 25 с, и тест падал при верном коде. Зависший процесс
// по-прежнему даёт падение: по истечении предела он снимается, код выхода остаётся null.
const processLimit = 60_000;
// Предел теста чуть больше предела процесса: тест должен дождаться его снятия.
const testLimit = processLimit + 10_000;

type RunResult = { exitCode: number | null; stdout: string; stderr: string };

// Запускает файл сервера отдельным процессом и ждёт его завершения.
function runServer(env: Record<string, string>): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', serverFile],
      { env: { ...process.env, ...env }, timeout: processLimit },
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

// Занимает порт на 127.0.0.1, чтобы сервер не смог его открыть.
function occupyPort(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const blocker = createServer();
    blocker.once('error', reject);
    blocker.listen(port, '127.0.0.1', () => resolve(blocker));
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

// Ждёт, пока процесс напечатает строку в stdout. Отказ, если процесс завершился раньше
// или строка не появилась за предел времени (тогда вызывающий снимет процесс в finally).
function waitForOutput(child: ReturnType<typeof spawn>, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('сервер не запустился вовремя')), processLimit);
    let output = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(text)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`сервер завершился с кодом ${code}`));
    });
  });
}

// concurrent: три процесса запускаются одновременно, файл ждёт самый долгий, а не сумму.
describe.concurrent('запуск сервера отдельным процессом', () => {
  it(
    'неверные PORT и HOST: код выхода 1, в stderr названы обе переменные, стека нет',
    { timeout: testLimit },
    async () => {
      // Запускаем настоящий файл сервера: так проверяется именно поведение при старте.
      const result = await runServer({ PORT: 'abc', HOST: '   ' });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Неверные настройки сервера');
      expect(result.stderr).toContain('PORT');
      expect(result.stderr).toContain('HOST');
      expect(result.stderr).not.toMatch(/\n\s+at /);
    },
  );

  it(
    'занятый порт: код выхода 1, в stderr короткая строка без стека, полная ошибка в журнале',
    { timeout: testLimit },
    async () => {
      const port = await findFreePort();
      const blocker = await occupyPort(port);

      try {
        const result = await runServer({
          HOST: '127.0.0.1',
          PORT: String(port),
          LOG_LEVEL: 'info',
        });

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain('Сервер не запустился');
        expect(result.stderr).toContain('EADDRINUSE');
        expect(result.stderr).not.toMatch(/\n\s+at /);
        // Журнал pino пишет в stdout строки JSON; в записи о сбое есть стек.
        expect(result.stdout).toContain('сервер не запустился');
        expect(result.stdout).toContain('"stack"');
      } finally {
        await closeServer(blocker);
      }
    },
  );

  it(
    'верные настройки: открывает порт и отвечает на GET /health',
    { timeout: testLimit },
    async () => {
      const port = await findFreePort();
      const child = spawn(process.execPath, ['--import', 'tsx', serverFile], {
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
      });

      try {
        await waitForOutput(child, 'Сервер запущен');

        // Запрос к локальному серверу на этой же машине, не во внешнюю сеть.
        // tester: предел ожидания ответа (рекомендация 2 reviewer, TASK-018): зависший
        // ответ даёт понятное падение, а процесс снимается в finally.
        const response = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(10_000),
        });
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
    },
  );
});

// Без отдельного процесса: server.ts на любой сбой listen делает одно и то же
// (catch: запись в журнал, строка startupFailureLine в stderr, process.exit(1)),
// и этот путь уже проверен процессом на занятом порту. Здесь проверяется то, чем этот
// случай отличается: listen на таком адресе отказывает, а не ждёт без конца.
describe('сбой запуска без отдельного процесса', () => {
  // tester: свой предел (TASK-018, security): buildApp() и listen под нагрузкой полного
  // прогона не укладывались в 5 с по умолчанию.
  it(
    'HOST — адрес, которого нет на машине: listen отказывает, строка о сбое собирается',
    {
      timeout: testLimit,
    },
    async () => {
      // 203.0.113.1 — документационный адрес (TEST-NET-3), на машине его нет.
      // Это IP-адрес, поэтому DNS-запросов в сеть не будет.
      const port = await findFreePort();
      const app = buildApp();

      try {
        const error: unknown = await app.listen({ host: '203.0.113.1', port }).then(
          () => null,
          (rejected: unknown) => rejected,
        );

        expect(error).toBeInstanceOf(Error);
        const line = startupFailureLine(error);
        expect(line).toContain('Сервер не запустился');
        expect(line).toContain('EADDRNOTAVAIL');
        expect(line).not.toMatch(/\n\s+at /);
      } finally {
        await app.close();
      }
    },
  );
});
