import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeInOrder, closeOnSignals, closeTimeoutMs } from '../src/shutdown.ts';

// Сколько docker stop ждёт сервер (stop_grace_period у app в docker-compose.prod.yml).
function stopGraceSeconds(): number {
  const compose = fileURLToPath(new URL('../../../docker-compose.prod.yml', import.meta.url));
  const match = /stop_grace_period:\s*(\d+)s/.exec(readFileSync(compose, 'utf8'));
  return Number(match?.[1]);
}

// TASK-026: корректное завершение. docker stop шлёт процессу SIGTERM, ждёт stop_grace_period
// (30 с) и снимает его SIGKILL. За это время сервер закрывает HTTP (дожидается начатых запросов),
// останавливает очередь и закрывает пул базы.
// На Windows сигналы процессу не доходят, поэтому проверка без отдельного процесса:
// источник сигналов и выход подменены.

// Ждать, пока выполнятся уже поставленные обещания.
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('closeOnSignals', () => {
  it.each(['SIGTERM', 'SIGINT'] as const)(
    '%s: закрывает приложение и выходит с кодом 0',
    async (signal) => {
      const signals = new EventEmitter();
      const close = vi.fn(async () => {});
      const exit = vi.fn();

      closeOnSignals({ close }, { signals, exit, onError: vi.fn() });
      signals.emit(signal);
      await settle();

      expect(close).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledWith(0);
    },
  );

  it('выход только после того, как закрытие закончилось', async () => {
    const signals = new EventEmitter();
    let finish: () => void = () => {};
    const close = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const exit = vi.fn();

    closeOnSignals({ close }, { signals, exit, onError: vi.fn() });
    signals.emit('SIGTERM');
    await settle();
    expect(exit).not.toHaveBeenCalled();

    finish();
    await settle();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('закрытие упало: ошибка передана в onError, код выхода 1', async () => {
    const signals = new EventEmitter();
    const failure = new Error('пул не закрылся');
    const onError = vi.fn();
    const exit = vi.fn();

    closeOnSignals({ close: () => Promise.reject(failure) }, { signals, exit, onError });
    signals.emit('SIGTERM');
    await settle();

    expect(onError).toHaveBeenCalledWith(failure);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('повторный сигнал не запускает второе закрытие', async () => {
    const signals = new EventEmitter();
    const close = vi.fn(() => new Promise<void>(() => {}));

    closeOnSignals({ close }, { signals, exit: vi.fn(), onError: vi.fn() });
    signals.emit('SIGTERM');
    signals.emit('SIGINT');
    await settle();

    expect(close).toHaveBeenCalledOnce();
  });
});

// TASK-034 (перенос из TASK-026): свой предел времени у закрытия. Без него зависшее
// закрытие ждало SIGKILL от docker stop, и в журнале не оставалось причины.
describe('closeOnSignals: предел времени закрытия', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('предел меньше stop_grace_period из compose и больше таймаута очереди (10 с)', () => {
    expect(closeTimeoutMs).toBeGreaterThan(10_000);
    expect(closeTimeoutMs).toBeLessThan(stopGraceSeconds() * 1000);
  });

  it('закрытие зависло: по пределу ошибка в onError и выход 1', async () => {
    vi.useFakeTimers();
    const signals = new EventEmitter();
    const exit = vi.fn();
    const onError = vi.fn();

    closeOnSignals({ close: () => new Promise<void>(() => {}) }, { signals, exit, onError });
    signals.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(closeTimeoutMs - 1);
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(onError).toHaveBeenCalledOnce();
    expect(String(onError.mock.calls[0]?.[0])).toMatch(/не закрылся/);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('закрытие успело: предел снят, выход 0 ровно один раз', async () => {
    vi.useFakeTimers();
    const signals = new EventEmitter();
    const exit = vi.fn();
    const onError = vi.fn();

    closeOnSignals({ close: async () => {} }, { signals, exit, onError });
    signals.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(closeTimeoutMs * 2);

    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(onError).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('предел задаётся параметром', async () => {
    vi.useFakeTimers();
    const signals = new EventEmitter();
    const exit = vi.fn();

    closeOnSignals(
      { close: () => new Promise<void>(() => {}) },
      { signals, exit, onError: vi.fn(), timeoutMs: 500 },
    );
    signals.emit('SIGINT');
    await vi.advanceTimersByTimeAsync(500);

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe('closeInOrder', () => {
  it('закрывает по порядку: следующее только после предыдущего', async () => {
    const order: string[] = [];
    const step = (name: string) => async () => {
      await settle();
      order.push(name);
    };

    await closeInOrder([step('очередь'), step('база')]);

    expect(order).toEqual(['очередь', 'база']);
  });

  it('сбой одного шага не мешает остальным, ошибка уходит дальше', async () => {
    const closed: string[] = [];
    const failure = new Error('очередь не остановилась');

    await expect(
      closeInOrder([
        () => Promise.reject(failure),
        async () => {
          closed.push('база');
        },
      ]),
    ).rejects.toBe(failure);
    expect(closed).toEqual(['база']);
  });
});
