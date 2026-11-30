import type { LogStream } from '../../src/logger.ts';

// Собирает строки журнала в память, чтобы тест мог их прочитать.
// pino пишет каждую запись одной строкой JSON через метод write.
export type LogCapture = {
  stream: LogStream;
  lines: string[];
  // Весь журнал одной строкой: удобно искать в нём секрет.
  text(): string;
};

export function captureLogs(): LogCapture {
  const lines: string[] = [];
  return {
    stream: {
      write(line: string) {
        lines.push(line);
      },
    },
    lines,
    text: () => lines.join(''),
  };
}
