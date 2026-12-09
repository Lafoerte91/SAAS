import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { closeInOrder, closeOnSignals } from '../src/shutdown.ts';

// TASK-026: корректное завершение. docker stop шлёт процессу SIGTERM, ждёт 10 с и снимает
// его SIGKILL. За это время сервер закрывает HTTP (дожидается начатых запросов),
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
