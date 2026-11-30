import { describe, expect, it } from 'vitest';
import { startupFailureLine } from '../src/startup-error.ts';

// Похож на настоящий токен Telegram (число:строка), но выдуман для теста.
const FAKE_BOT_TOKEN = '123456789:AAFakeTokenForTests_only-123';

// Строку о сбое запуска server.ts печатает в stderr мимо журнала.
// Сам server.ts в тесте не подключить (при подключении он сразу запускает сервер),
// поэтому проверяем функцию, которая собирает эту строку.
describe('строка о сбое запуска для stderr', () => {
  it('токен бота в тексте ошибки маскируется', () => {
    const error = new Error(`request to https://api.telegram.org/bot${FAKE_BOT_TOKEN}/setWebhook`);

    const line = startupFailureLine(error);

    expect(line).toContain('Сервер не запустился');
    expect(line).toContain('api.telegram.org/bot[REDACTED]');
    expect(line).not.toContain(FAKE_BOT_TOKEN);
    expect(line).not.toContain('AAFakeTokenForTests_only-123');
  });

  it('токен с двоеточием в виде %3A тоже маскируется', () => {
    const encoded = FAKE_BOT_TOKEN.replace(':', '%3A');

    const line = startupFailureLine(new Error(`failed: /bot${encoded}/getMe`));

    expect(line).not.toContain('AAFakeTokenForTests_only-123');
  });

  it('без стека: только текст ошибки', () => {
    const line = startupFailureLine(new Error('listen EADDRINUSE 127.0.0.1:3000'));

    expect(line).toBe('Сервер не запустился: listen EADDRINUSE 127.0.0.1:3000');
  });

  it('брошено не-ошибка: строка тоже проходит через маску', () => {
    const line = startupFailureLine(`/bot${FAKE_BOT_TOKEN}/getMe`);

    expect(line).not.toContain(FAKE_BOT_TOKEN);
  });
});

describe('tester: строка о сбое запуска для не-ошибок и закодированного токена', () => {
  it('строка: текст как есть, с префиксом', () => {
    expect(startupFailureLine('port is busy')).toBe('Сервер не запустился: port is busy');
  });

  it('null и undefined: строка собирается, функция не бросает', () => {
    expect(startupFailureLine(null)).toBe('Сервер не запустился: null');
    expect(startupFailureLine(undefined)).toBe('Сервер не запустился: undefined');
  });

  it('обычный объект: функция не бросает, поля объекта не выводятся', () => {
    const line = startupFailureLine({ password: 'OBJECT-FIELD-SECRET' });

    expect(line.startsWith('Сервер не запустился: ')).toBe(true);
    expect(line).not.toContain('OBJECT-FIELD-SECRET');
  });

  it('объект с токеном в toString тоже проходит через маску', () => {
    const line = startupFailureLine({ toString: () => `/bot${FAKE_BOT_TOKEN}/getMe` });

    expect(line).not.toContain('AAFakeTokenForTests_only-123');
  });

  it('ошибка с токеном в виде %3A: маска срабатывает, строчные %3a тоже', () => {
    const upper = FAKE_BOT_TOKEN.replace(':', '%3A');
    const lower = FAKE_BOT_TOKEN.replace(':', '%3a');

    const line = startupFailureLine(
      new Error(`https://api.telegram.org/bot${upper}/getMe and /bot${lower}/setWebhook`),
    );

    expect(line).not.toContain('AAFakeTokenForTests_only-123');
    expect(line).not.toContain('123456789');
    expect(line.match(/\/bot\[REDACTED\]/g)).toHaveLength(2);
  });

  it('строка с токеном в виде %3A маскируется', () => {
    const line = startupFailureLine(`/bot${FAKE_BOT_TOKEN.replace(':', '%3A')}/getMe`);

    expect(line).not.toContain('AAFakeTokenForTests_only-123');
  });
});

describe('строка о сбое запуска, когда причину прочитать нельзя', () => {
  it('бросающий toString: постоянная строка «причина неизвестна»', () => {
    const value = {
      toString(): string {
        throw new Error('TO-STRING-FAILED');
      },
    };

    expect(startupFailureLine(value)).toBe('Сервер не запустился: причина неизвестна');
  });

  it('объект без прототипа: постоянная строка «причина неизвестна»', () => {
    const value: object = Object.create(null);

    expect(startupFailureLine(value)).toBe('Сервер не запустился: причина неизвестна');
  });
});

// tester: server.ts вызывает startupFailureLine внутри catch. Если функция бросит,
// process.exit(1) не выполнится, а в stderr уйдёт новое исключение вместо причины сбоя.
describe('tester: строка о сбое запуска не бросает на необычных значениях', () => {
  it('объект без прототипа (у него нет toString)', () => {
    const value: object = Object.create(null);

    expect(() => startupFailureLine(value)).not.toThrow();
    expect(startupFailureLine(value).startsWith('Сервер не запустился')).toBe(true);
  });

  it('Proxy, у которого бросают все ловушки: «причина неизвестна»', () => {
    const trap = (): never => {
      throw new Error('PROXY-TRAP-SECRET');
    };
    const value: object = new Proxy(
      {},
      {
        get: trap,
        has: trap,
        getPrototypeOf: trap,
        ownKeys: trap,
        getOwnPropertyDescriptor: trap,
        defineProperty: trap,
        set: trap,
        deleteProperty: trap,
        isExtensible: trap,
        preventExtensions: trap,
        setPrototypeOf: trap,
      },
    );

    expect(() => startupFailureLine(value)).not.toThrow();
    expect(startupFailureLine(value)).toBe('Сервер не запустился: причина неизвестна');
  });

  it('объект с бросающим Symbol.toPrimitive: «причина неизвестна»', () => {
    const value = {
      [Symbol.toPrimitive](): string {
        throw new Error('TO-PRIMITIVE-SECRET');
      },
      toString: () => 'TO-STRING-NOT-USED',
    };

    expect(() => startupFailureLine(value)).not.toThrow();
    expect(startupFailureLine(value)).toBe('Сервер не запустился: причина неизвестна');
  });

  it('Symbol.toPrimitive возвращает не строку, а объект: «причина неизвестна»', () => {
    // String() бросает TypeError, если toPrimitive вернул объект.
    const value = {
      [Symbol.toPrimitive]: (): unknown => ({}),
    };

    expect(startupFailureLine(value)).toBe('Сервер не запустился: причина неизвестна');
  });

  it('ошибка, у которой геттер message бросает', () => {
    const error = new Error('outer');
    Object.defineProperty(error, 'message', {
      get() {
        throw new Error('MESSAGE-GETTER-FAILED');
      },
    });

    expect(() => startupFailureLine(error)).not.toThrow();
    expect(startupFailureLine(error).startsWith('Сервер не запустился')).toBe(true);
  });
});
