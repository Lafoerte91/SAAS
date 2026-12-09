import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PgBoss } from 'pg-boss';
import { buildApp } from '../src/app.ts';
import { createQueue } from '../src/db/queue.ts';
import { closeInOrder, closeOnSignals } from '../src/shutdown.ts';

// tester, TASK-026: корректное завершение сервера.
// Собирается то же, что в server.ts: приложение, хук onClose с closeInOrder (очередь, база)
// и closeOnSignals. Источник сигналов и выход подменены (на Windows сигнал процессу не послать).
// Порт открывается только на 127.0.0.1, запросы в интернет не идут.

const settle = () => new Promise((resolve) => setImmediate(resolve));

let opened: FastifyInstance[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(opened.map((app) => app.close().catch(() => undefined)));
  opened = [];
});

type Harness = {
  app: FastifyInstance;
  events: string[];
  signals: EventEmitter;
  exit: ReturnType<typeof vi.fn>;
  onError: ReturnType<typeof vi.fn>;
};

// Приложение как на сервере: шаги закрытия пишут себя в events.
function harness(
  steps: { queue?: () => Promise<void>; database?: () => Promise<void> } = {},
): Harness {
  const events: string[] = [];
  const app = buildApp();
  opened.push(app);
  app.addHook('onClose', () =>
    closeInOrder([
      async () => {
        events.push('очередь: начало');
        await (steps.queue ?? (async () => {}))();
        events.push('очередь: остановлена');
      },
      async () => {
        await (steps.database ?? (async () => {}))();
        events.push('база: закрыта');
      },
    ]),
  );
  const signals = new EventEmitter();
  const exit = vi.fn((code: number) => {
    events.push(`выход ${code}`);
  });
  const onError = vi.fn();
  closeOnSignals(app, { signals, exit, onError });
  return { app, events, signals, exit, onError };
}

// Запрос без keep-alive: соединение закрывается после ответа.
function get(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: 'GET', agent: false },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('tester-task-026: порядок закрытия', () => {
  it('SIGTERM во время запроса: запрос доходит до ответа, затем очередь, затем база, затем выход 0', async () => {
    const h = harness();
    let release: () => void = () => {};
    let entered: () => void = () => {};
    const inHandler = new Promise<void>((resolve) => (entered = resolve));
    h.app.get('/slow', async () => {
      entered();
      await new Promise<void>((resolve) => (release = resolve));
      h.events.push('запрос: ответ');
      return { done: true };
    });
    await h.app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = h.app.server.address() as AddressInfo;

    const pending = get(port, '/slow');
    await inHandler;
    h.signals.emit('SIGTERM');
    await settle();
    // Запрос ещё идёт: ни очередь, ни база не тронуты, процесс не завершён.
    expect(h.events).toEqual([]);
    expect(h.exit).not.toHaveBeenCalled();

    release();
    const response = await pending;
    await vi.waitFor(() => expect(h.exit).toHaveBeenCalled());

    expect(response).toEqual({ status: 200, body: '{"done":true}' });
    expect(h.events).toEqual([
      'запрос: ответ',
      'очередь: начало',
      'очередь: остановлена',
      'база: закрыта',
      'выход 0',
    ]);
    expect(h.onError).not.toHaveBeenCalled();
  });

  it('база закрывается только после того, как очередь доделала задачу', async () => {
    let finishQueue: () => void = () => {};
    const h = harness({
      queue: () => new Promise<void>((resolve) => (finishQueue = resolve)),
    });

    h.signals.emit('SIGTERM');
    await vi.waitFor(() => expect(h.events).toContain('очередь: начало'));
    await settle();
    expect(h.events).not.toContain('база: закрыта');

    finishQueue();
    await vi.waitFor(() => expect(h.exit).toHaveBeenCalledWith(0));
    expect(h.events.slice(-3)).toEqual(['очередь: остановлена', 'база: закрыта', 'выход 0']);
  });
});

describe('tester-task-026: повторный сигнал', () => {
  it('второй SIGTERM: закрытие одно, выход один', async () => {
    const h = harness();

    h.signals.emit('SIGTERM');
    h.signals.emit('SIGTERM');
    await vi.waitFor(() => expect(h.exit).toHaveBeenCalled());
    await settle();

    expect(h.events.filter((event) => event === 'база: закрыта')).toHaveLength(1);
    expect(h.exit).toHaveBeenCalledOnce();
  });

  it('после первого SIGTERM он больше не перехвачен: на сервере повтор завершает процесс сразу', () => {
    const h = harness();
    expect(h.signals.listenerCount('SIGTERM')).toBe(1);

    h.signals.emit('SIGTERM');

    expect(h.signals.listenerCount('SIGTERM')).toBe(0);
  });

  it('SIGINT во время закрытия по SIGTERM: второго закрытия нет', async () => {
    const close = vi.fn(() => new Promise<void>(() => {}));
    const signals = new EventEmitter();
    closeOnSignals({ close }, { signals, exit: vi.fn(), onError: vi.fn() });

    signals.emit('SIGTERM');
    signals.emit('SIGINT');
    signals.emit('SIGINT');
    await settle();

    expect(close).toHaveBeenCalledOnce();
  });

  it('без сигнала приложение не закрывается', async () => {
    const h = harness();
    await settle();

    expect(h.events).toEqual([]);
    expect(h.exit).not.toHaveBeenCalled();
  });
});

describe('tester-task-026: сбой одного шага закрытия', () => {
  it('очередь упала при остановке: база всё равно закрыта, ошибка в журнал, выход 1', async () => {
    const failure = new Error('очередь не остановилась');
    const h = harness({
      queue: () => Promise.reject(failure),
    });

    h.signals.emit('SIGTERM');
    await vi.waitFor(() => expect(h.exit).toHaveBeenCalled());

    expect(h.events).toContain('база: закрыта');
    expect(h.onError).toHaveBeenCalledWith(failure);
    expect(h.exit).toHaveBeenCalledWith(1);
    expect(h.exit).toHaveBeenCalledOnce();
  });

  it('база упала при закрытии: очередь остановлена до неё, выход 1', async () => {
    const failure = new Error('пул не закрылся');
    const h = harness({ database: () => Promise.reject(failure) });

    h.signals.emit('SIGTERM');
    await vi.waitFor(() => expect(h.exit).toHaveBeenCalled());

    expect(h.events).toContain('очередь: остановлена');
    expect(h.onError).toHaveBeenCalledWith(failure);
    expect(h.exit).toHaveBeenCalledWith(1);
  });

  it('упали оба шага: дальше уходит первая ошибка, оба шага выполнены', async () => {
    const first = new Error('первая');
    const second = new Error('вторая');
    const ran: string[] = [];

    await expect(
      closeInOrder([
        async () => {
          ran.push('1');
          throw first;
        },
        async () => {
          ran.push('2');
          throw second;
        },
      ]),
    ).rejects.toBe(first);
    expect(ran).toEqual(['1', '2']);
  });

  it('шаг бросил не Error, а строку: остальные шаги выполнены, значение уходит дальше', async () => {
    const ran: string[] = [];

    await expect(
      closeInOrder([
        () => Promise.reject('строка'),
        async () => {
          ran.push('база');
        },
      ]),
    ).rejects.toBe('строка');
    expect(ran).toEqual(['база']);
  });

  it('пустой список шагов: закрытие проходит', async () => {
    await expect(closeInOrder([])).resolves.toBeUndefined();
  });
});

// Предел времени: docker stop ждёт stop_grace_period и снимает процесс. Очередь
// дожидается начатых задач не дольше своего таймаута, он должен быть меньше этого предела.
const composeFile = fileURLToPath(new URL('../../../docker-compose.prod.yml', import.meta.url));

function stopGraceSeconds(): number {
  const match = /stop_grace_period:\s*(\d+)s/.exec(readFileSync(composeFile, 'utf8'));
  return Number(match?.[1]);
}

function fakeBoss() {
  return {
    createQueue: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
}

describe('tester-task-026: таймаут закрытия', () => {
  it('очередь останавливается мягко, с таймаутом меньше stop_grace_period сервера', async () => {
    const boss = fakeBoss();
    const queue = await createQueue(boss as unknown as PgBoss);

    await queue.stop();

    expect(boss.stop).toHaveBeenCalledOnce();
    const [options] = boss.stop.mock.calls[0] as unknown as [
      { graceful: boolean; timeout: number },
    ];
    expect(options.graceful).toBe(true);
    expect(options.timeout).toBeGreaterThan(0);
    expect(options.timeout).toBeLessThan(stopGraceSeconds() * 1000);
  });

  it('у app в compose задан stop_grace_period', () => {
    expect(stopGraceSeconds()).toBeGreaterThanOrEqual(10);
  });

  it('часы подменены: очередь ждёт задачу 10 с, база закрывается только после этого', async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    const exit = vi.fn();
    const signals = new EventEmitter();
    const app = {
      close: () =>
        closeInOrder([
          () =>
            new Promise<void>((resolve) =>
              setTimeout(() => {
                events.push('очередь');
                resolve();
              }, 10_000),
            ),
          async () => {
            events.push('база');
          },
        ]),
    };
    closeOnSignals(app, { signals, exit, onError: vi.fn() });

    signals.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(events).toEqual([]);
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(['очередь', 'база']);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('часы подменены: зависшее закрытие не даёт ложного «выход 0» (снимает docker stop)', async () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    const signals = new EventEmitter();
    closeOnSignals(
      { close: () => new Promise<void>(() => {}) },
      { signals, exit, onError: vi.fn() },
    );

    signals.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(stopGraceSeconds() * 1000 * 2);

    expect(exit).not.toHaveBeenCalledWith(0);
  });
});
