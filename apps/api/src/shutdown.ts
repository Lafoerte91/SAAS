// Корректное завершение сервера (TASK-026).
// docker stop (и обновление версии) шлёт процессу SIGTERM, ждёт 10 с и снимает его SIGKILL.
// За это время сервер должен: перестать принимать запросы и дождаться начатых (app.close),
// остановить очередь (начатые задачи доделываются) и только потом закрыть пул базы.

export type Closable = { close(): Promise<unknown> };

// Откуда приходят сигналы: process на сервере, EventEmitter в тестах.
export type SignalSource = { once(signal: 'SIGTERM' | 'SIGINT', listener: () => void): unknown };

export type ShutdownOptions = {
  signals: SignalSource;
  exit: (code: number) => void;
  // Сбой при закрытии: в журнал. Код выхода тогда 1.
  onError: (error: unknown) => void;
};

// SIGTERM шлёт docker stop, SIGINT это Ctrl+C в терминале.
// once: повторный сигнал во время закрытия уже не перехвачен, и Node завершает процесс сразу.
// Так человек, который нажал Ctrl+C второй раз, не ждёт зависшее закрытие.
export function closeOnSignals(app: Closable, options: ShutdownOptions): void {
  let closing = false;
  const onSignal = () => {
    if (closing) {
      return;
    }
    closing = true;
    app.close().then(
      () => options.exit(0),
      (error: unknown) => {
        options.onError(error);
        options.exit(1);
      },
    );
  };
  options.signals.once('SIGTERM', onSignal);
  options.signals.once('SIGINT', onSignal);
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
