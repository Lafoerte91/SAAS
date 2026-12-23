// Корректное завершение сервера (TASK-026).
// docker stop (и обновление версии) шлёт процессу SIGTERM, ждёт stop_grace_period (30 с
// в docker-compose.prod.yml) и снимает его SIGKILL. За это время сервер должен: перестать
// принимать запросы и дождаться начатых (app.close), остановить очередь (начатые задачи
// доделываются) и только потом закрыть пул базы.

export type Closable = { close(): Promise<unknown> };

// Откуда приходят сигналы: process на сервере, EventEmitter в тестах.
export type SignalSource = { once(signal: 'SIGTERM' | 'SIGINT', listener: () => void): unknown };

export type ShutdownOptions = {
  signals: SignalSource;
  exit: (code: number) => void;
  // Сбой при закрытии: в журнал. Код выхода тогда 1.
  onError: (error: unknown) => void;
  // Предел времени закрытия, мс. Не задан: closeTimeoutMs.
  timeoutMs?: number;
};

// Свой предел времени закрытия (TASK-034). Почему 20 с: очередь сама ждёт начатые задачи
// до 10 с (src/db/queue.ts), а docker stop снимает процесс через 30 с. Со своим пределом
// зависшее закрытие оставляет в журнале причину и код выхода 1, а не обрывается молча.
export const closeTimeoutMs = 20_000;

export class ShutdownTimeoutError extends Error {
  override name = 'ShutdownTimeoutError';
}

// SIGTERM шлёт docker stop, SIGINT это Ctrl+C в терминале.
// once: каждый сигнал перехвачен один раз. Повтор того же сигнала во время закрытия
// уже не перехвачен, и Node завершает процесс сразу: человек, который нажал Ctrl+C
// второй раз, не ждёт зависшее закрытие. Другой сигнал (SIGINT после SIGTERM) ещё
// перехвачен и ничего не делает: закрытие уже идёт и ограничено своим пределом.
export function closeOnSignals(app: Closable, options: ShutdownOptions): void {
  let closing = false;
  const onSignal = () => {
    if (closing) {
      return;
    }
    closing = true;
    closeWithTimeout(app, options);
  };
  options.signals.once('SIGTERM', onSignal);
  options.signals.once('SIGINT', onSignal);
}

// Закрыть и выйти ровно один раз: по окончании закрытия или по пределу, что раньше.
function closeWithTimeout(app: Closable, options: ShutdownOptions): void {
  const timeoutMs = options.timeoutMs ?? closeTimeoutMs;
  let finished = false;
  // failure в обёртке: закрытие может отклониться и с undefined, это тоже сбой.
  const finish = (failure?: { error: unknown }) => {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(timer);
    if (failure !== undefined) {
      options.onError(failure.error);
    }
    options.exit(failure === undefined ? 0 : 1);
  };
  const timer = setTimeout(() => {
    finish({ error: new ShutdownTimeoutError(`сервер не закрылся за ${timeoutMs} мс`) });
  }, timeoutMs);
  app.close().then(
    () => finish(),
    (error: unknown) => finish({ error }),
  );
}

// Закрыть по порядку: очередь раньше базы, потому что задачи очереди при остановке
// доделываются и ещё ходят в базу. Почему не два отдельных хука onClose: порядок хуков
// одного уровня в Fastify не задан документацией явно, а здесь он важен.
// Сбой одного шага не мешает остальным; первая ошибка уходит дальше после всех шагов.
export async function closeInOrder(steps: Array<() => Promise<unknown>>): Promise<void> {
  let firstError: unknown;
  let failed = false;
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      if (!failed) {
        firstError = error;
        failed = true;
      }
    }
  }
  if (failed) {
    throw firstError;
  }
}
