import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';

// Значения по умолчанию для настроек, которые здесь не проверяются.
// botsDisabledReason (TASK-024): без ключа шифрования и публичного адреса боты выключены.
const defaults = {
  // TASK-026: без NODE_ENV=production сервер не боевой.
  production: false,
  logLevel: 'info',
  trustProxy: [],
  devLetters: false,
  botsDisabledReason: 'подключение ботов выключено: не задано BOT_TOKEN_ENCRYPTION_KEY, PUBLIC_URL',
};

describe('loadConfig', () => {
  it('берёт значения по умолчанию, если переменные не заданы', () => {
    expect(loadConfig({})).toEqual({ host: '127.0.0.1', port: 3000, ...defaults });
  });

  it('читает HOST и PORT из окружения, PORT превращает в число', () => {
    expect(loadConfig({ HOST: '0.0.0.0', PORT: '8080' })).toEqual({
      host: '0.0.0.0',
      port: 8080,
      ...defaults,
    });
  });

  it('PORT не число: ошибка с именем переменной', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(ConfigError);
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/PORT/);
  });

  it('PORT вне диапазона 1..65535: ошибка', () => {
    expect(() => loadConfig({ PORT: '70000' })).toThrow(/PORT/);
    expect(() => loadConfig({ PORT: '0' })).toThrow(/PORT/);
  });

  it('пустые HOST и PORT (как в .env.example) считаются незаданными', () => {
    expect(loadConfig({ HOST: '', PORT: '' })).toEqual({
      host: '127.0.0.1',
      port: 3000,
      ...defaults,
    });
  });

  it('HOST из одних пробелов: ошибка с именем переменной', () => {
    expect(() => loadConfig({ HOST: '   ' })).toThrow(/HOST/);
  });
});

describe('loadConfig: LOG_LEVEL', () => {
  it('по умолчанию info', () => {
    expect(loadConfig({}).logLevel).toBe('info');
  });

  it('читает уровень из окружения', () => {
    expect(loadConfig({ LOG_LEVEL: 'debug' }).logLevel).toBe('debug');
  });

  it('неизвестный уровень: ошибка с именем переменной, без значения', () => {
    expect(() => loadConfig({ LOG_LEVEL: 'LOUD-VALUE' })).toThrow(/LOG_LEVEL/);
    expect(() => loadConfig({ LOG_LEVEL: 'LOUD-VALUE' })).not.toThrow(/LOUD-VALUE/);
  });
});

describe('loadConfig: TRUST_PROXY', () => {
  it('по умолчанию пустой список: прокси не доверяем', () => {
    expect(loadConfig({}).trustProxy).toEqual([]);
  });

  it('список адресов и подсетей через запятую, пробелы отбрасываются', () => {
    expect(loadConfig({ TRUST_PROXY: '10.0.0.1, 10.0.0.0/8 ,::1' }).trustProxy).toEqual([
      '10.0.0.1',
      '10.0.0.0/8',
      '::1',
    ]);
  });

  it('не адрес: ошибка с именем переменной, без значения', () => {
    expect(() => loadConfig({ TRUST_PROXY: 'PROXY-VALUE' })).toThrow(/TRUST_PROXY/);
    expect(() => loadConfig({ TRUST_PROXY: 'PROXY-VALUE' })).not.toThrow(/PROXY-VALUE/);
  });

  it('true не принимается: доверять всем прокси нельзя', () => {
    expect(() => loadConfig({ TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY/);
  });

  // Подсеть /8 для IPv6 стала слишком широкой (правило Н-2: не короче /32), поэтому /32.
  it('tester: полный адрес IPv6 и подсеть IPv6 принимаются', () => {
    expect(loadConfig({ TRUST_PROXY: '2001:db8::1,fd00::/32' }).trustProxy).toEqual([
      '2001:db8::1',
      'fd00::/32',
    ]);
  });

  it('tester: подсеть IPv4 с маской /32 принимается', () => {
    expect(loadConfig({ TRUST_PROXY: '192.168.1.10/32' }).trustProxy).toEqual(['192.168.1.10/32']);
  });

  it.each(['10.0.0.0/33', '256.0.0.1', '10.0.0', 'fd00::/129', 'gggg::1', '10.0.0.1/abc'])(
    'tester: неверный адрес или подсеть %s отклоняется',
    (value) => {
      expect(() => loadConfig({ TRUST_PROXY: value })).toThrow(ConfigError);
      expect(() => loadConfig({ TRUST_PROXY: value })).toThrow(/TRUST_PROXY/);
    },
  );

  it('tester: один неверный адрес в списке отклоняет весь список', () => {
    expect(() => loadConfig({ TRUST_PROXY: '10.0.0.1, nope' })).toThrow(/TRUST_PROXY/);
  });

  it('tester: только запятые и пробелы: пустой список', () => {
    expect(loadConfig({ TRUST_PROXY: ' , ,' }).trustProxy).toEqual([]);
  });

  // Подсети, которые означают «доверять всем» или почти всем адресам.
  // ::ffff:0:0/96 и ::/32 покрывают все адреса IPv4 в записи IPv6.
  it.each([
    '0.0.0.0/0',
    '::/0',
    '0.0.0.0/1',
    '0.0.0.0/1,128.0.0.0/1',
    '10.0.0.0/7',
    '2001:db8::/31',
    '::ffff:0:0/96',
    '0:0:0:0:0:ffff:0:0/96',
    '::ffff:10.0.0.0/104',
    '::/32',
  ])('слишком широкая подсеть %s отклоняется, значение в ошибку не попадает', (value) => {
    expect(() => loadConfig({ TRUST_PROXY: value })).toThrow(ConfigError);
    expect(() => loadConfig({ TRUST_PROXY: value })).toThrow(/TRUST_PROXY/);
    expect(() => loadConfig({ TRUST_PROXY: value })).not.toThrow(value);
  });

  it.each(['10.0.0.0/8', '192.168.0.0/16', 'fd00::/32', '2001:db8::/48', '10.0.0.1', '::1'])(
    'обычное значение %s принимается',
    (value) => {
      expect(loadConfig({ TRUST_PROXY: value }).trustProxy).toEqual([value]);
    },
  );

  it('одиночный адрес IPv4 в записи IPv6 принимается: это один прокси, а не подсеть', () => {
    expect(loadConfig({ TRUST_PROXY: '::ffff:10.0.0.1' }).trustProxy).toEqual(['::ffff:10.0.0.1']);
  });

  // Граница ширины: /7 и /31 на один бит шире разрешённого, /8 и /32 ровно на границе.
  it.each(['0.0.0.0/7', '::ffff:10.0.0.0/104', '::/31', '2001:db8::/31'])(
    'tester: подсеть %s отклоняется, значение в ошибку не попадает',
    (value) => {
      expect(() => loadConfig({ TRUST_PROXY: value })).toThrow(ConfigError);
      expect(() => loadConfig({ TRUST_PROXY: value })).toThrow(/TRUST_PROXY/);
      expect(() => loadConfig({ TRUST_PROXY: value })).not.toThrow(value);
    },
  );

  it.each(['10.0.0.0/8', '2001:db8::/32', '::ffff:10.0.0.1', '::1'])(
    'tester: значение %s на границе правила принимается',
    (value) => {
      expect(loadConfig({ TRUST_PROXY: value }).trustProxy).toEqual([value]);
    },
  );

  it('tester: широкая подсеть в списке с верными адресами: ошибка без значений списка', () => {
    // 192.0.2.77 выбран, когда в подсказке текста ошибки стоял пример 10.0.0.1
    // (с TASK-010 примеров в тексте нет).
    const value = '192.0.2.77, 0.0.0.0/7';
    expect(() => loadConfig({ TRUST_PROXY: value })).toThrow(/TRUST_PROXY/);
    expect(() => loadConfig({ TRUST_PROXY: value })).not.toThrow('0.0.0.0/7');
    expect(() => loadConfig({ TRUST_PROXY: value })).not.toThrow('192.0.2.77');
  });
});

describe('loadConfig: текст ошибки TRUST_PROXY', () => {
  // Если в подсказке стоит пример адреса, проверка «значение не попало в ошибку»
  // для этого адреса ничего не доказывает. Поэтому примеров в тексте нет совсем.
  it('не содержит примеров адресов, совпадающих с допустимыми значениями', () => {
    const value = '10.0.0.1, 10.0.0.0/8, 10.0.0.0/7';
    expect(() => loadConfig({ TRUST_PROXY: value })).toThrow(/TRUST_PROXY/);
    expect(() => loadConfig({ TRUST_PROXY: value })).not.toThrow('10.0.0.1');
    expect(() => loadConfig({ TRUST_PROXY: value })).not.toThrow('10.0.0.0/8');
  });

  it('ни одного IP-адреса в тексте ошибки', () => {
    expect(() => loadConfig({ TRUST_PROXY: 'nope' })).not.toThrow(/\d+\.\d+\.\d+\.\d+/);
  });
});

describe('loadConfig: граничные значения PORT', () => {
  it('PORT=1 (нижняя граница) принимается', () => {
    expect(loadConfig({ PORT: '1' }).port).toBe(1);
  });

  it('PORT=65535 (верхняя граница) принимается', () => {
    expect(loadConfig({ PORT: '65535' }).port).toBe(65535);
  });

  it('PORT=65536 (сразу за верхней границей): ошибка', () => {
    expect(() => loadConfig({ PORT: '65536' })).toThrow(ConfigError);
  });

  it('отрицательный PORT: ошибка', () => {
    expect(() => loadConfig({ PORT: '-1' })).toThrow(ConfigError);
  });

  it('дробный PORT: ошибка', () => {
    expect(() => loadConfig({ PORT: '3000.5' })).toThrow(/PORT/);
  });

  it('PORT из одних пробелов: ошибка, а не значение по умолчанию', () => {
    expect(() => loadConfig({ PORT: '   ' })).toThrow(/PORT/);
  });
});

describe('loadConfig: текст ошибки', () => {
  it('при неверных HOST и PORT называет обе переменные', () => {
    expect(() => loadConfig({ HOST: ' ', PORT: 'abc' })).toThrow(/HOST[\s\S]*PORT|PORT[\s\S]*HOST/);
  });

  it('начинается с понятного заголовка', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/^Неверные настройки сервера/);
  });

  it('посторонние переменные окружения не мешают', () => {
    expect(loadConfig({ PATH: '/usr/bin', SOMETHING: 'x', PORT: '4000' })).toEqual({
      host: '127.0.0.1',
      port: 4000,
      ...defaults,
    });
  });
});
