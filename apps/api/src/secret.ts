import { inspect } from 'node:util';

const HIDDEN = '[REDACTED]';

// Обёртка для секрета (пароль базы и т.п.). Почему так: настройки легко случайно записать
// в журнал целиком или вывести в тексте ошибки. Обёртка при любом выводе
// (JSON для журнала pino, строка, console.log/inspect) показывает [REDACTED],
// а само значение отдаёт только явным вызовом reveal() там, где оно действительно нужно.
// Значение лежит в приватном поле #value: его не видят ни JSON, ни inspect, ни перебор полей.
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return HIDDEN;
  }

  toJSON(): string {
    return HIDDEN;
  }

  [inspect.custom](): string {
    return `Secret(${HIDDEN})`;
  }
}
