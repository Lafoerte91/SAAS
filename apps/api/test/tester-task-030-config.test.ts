import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';
import { chooseMailer } from '../src/modules/auth/choose-mailer.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { SmtpMailer } from '../src/modules/auth/smtp-mailer.ts';
import { productionEnv } from './helpers/production-env.ts';

// tester, TASK-030: настройки писем сверх тестов developer.
// Частичные наборы во всех сочетаниях, пустые строки, граничные порты, SMTP_EXTRA_HEADER,
// выбор реализации и DEV_LETTERS. Значения секретов выдуманные и заметные, чтобы их было
// видно, если они попадут в текст ошибки.

const HOST = 'smtp-host-t030.example.test';
const USER = 'login-t030-777';
const PASSWORD = 'smtp-secret-t030-ПАРОЛЬ';
const FROM = 'sender-t030@example.test';
const HEADER_VALUE = '{"secret_header_t030":1}';

const required = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM'] as const;

const fullEnv: Record<(typeof required)[number], string> = {
  SMTP_HOST: HOST,
  SMTP_PORT: '587',
  SMTP_USER: USER,
  SMTP_PASSWORD: PASSWORD,
  SMTP_FROM: FROM,
};

const secrets = [HOST, USER, PASSWORD, FROM, HEADER_VALUE, 'secret_header_t030'];

function errorText(env: Record<string, string>): string {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('ожидался отказ запуска, а настройки приняты');
}

// Все непустые собственные подмножества пяти обязательных переменных (их 30).
function partialSubsets(): string[][] {
  const result: string[][] = [];
  for (let mask = 1; mask < (1 << required.length) - 1; mask += 1) {
    result.push(required.filter((_name, index) => (mask & (1 << index)) !== 0));
  }
  return result;
}

describe('tester-task-030: частичный набор SMTP во всех сочетаниях', () => {
  const subsets = partialSubsets();

  it('сочетаний 30', () => {
    expect(subsets).toHaveLength(30);
  });

  it.each(subsets.map((subset) => [subset.join('+'), subset]))(
    'заданы %s: отказ, названы ровно недостающие, значений нет',
    (_label, subset) => {
      const env: Record<string, string> = {};
      for (const name of subset) {
        env[name] = fullEnv[name as (typeof required)[number]];
      }

      const text = errorText(env);

      for (const name of required) {
        if (subset.includes(name)) {
          expect(text).not.toMatch(new RegExp(`не задано.*\\b${name}\\b`));
        } else {
          expect(text).toContain(name);
        }
      }
      for (const secret of secrets) {
        expect(text).not.toContain(secret);
      }
    },
  );

  it.each(subsets.map((subset) => [subset.join('+'), subset]))(
    'заданы %s и SMTP_EXTRA_HEADER: тоже отказ, значение заголовка не в тексте',
    (_label, subset) => {
      const env: Record<string, string> = { SMTP_EXTRA_HEADER: `X-T030: ${HEADER_VALUE}` };
      for (const name of subset) {
        env[name] = fullEnv[name as (typeof required)[number]];
      }

      const text = errorText(env);

      for (const secret of secrets) {
        expect(text).not.toContain(secret);
      }
    },
  );

  it.each(required)('%s пустой строкой при остальных: это «не задано», отказ', (name) => {
    const text = errorText({ ...fullEnv, [name]: '' });

    expect(text).toContain(name);
    for (const secret of secrets) {
      expect(text).not.toContain(secret);
    }
  });

  it.each(required)('%s из пробелов: отказ, без значений', (name) => {
    const text = errorText({ ...fullEnv, [name]: '   ' });

    expect(text).toContain(name);
    expect(text).not.toContain(PASSWORD);
  });

  it('все пустые и SMTP_EXTRA_HEADER пустой: настроек писем нет, сервер запускается', () => {
    const env = Object.fromEntries([...required, 'SMTP_EXTRA_HEADER'].map((name) => [name, '']));

    expect(loadConfig(env).mail).toBeUndefined();
  });

  it('частичный набор отказывает и на боевом сервере, без значений', () => {
    const text = errorText({ ...productionEnv, SMTP_PASSWORD: PASSWORD, SMTP_HOST: HOST });

    expect(text).toMatch(/SMTP_PORT/);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(HOST);
  });
});

describe('tester-task-030: SMTP_PORT', () => {
  it.each(['0', '65536', '-1', 'abc', '587.5', '99999999999'])(
    '%j: отказ с именем SMTP_PORT',
    (port) => {
      const text = errorText({ ...fullEnv, SMTP_PORT: port });

      expect(text).toContain('SMTP_PORT');
      expect(text).not.toContain(PASSWORD);
    },
  );

  it.each([
    ['1', 1],
    ['25', 25],
    ['465', 465],
    ['587', 587],
    ['2525', 2525],
    ['65535', 65535],
  ])('%j: принимается как число %i', (port, expected) => {
    expect(loadConfig({ ...fullEnv, SMTP_PORT: port }).mail?.port).toBe(expected);
  });
});

describe('tester-task-030: SMTP_EXTRA_HEADER', () => {
  function headerOf(value: string) {
    return loadConfig({ ...fullEnv, SMTP_EXTRA_HEADER: value }).mail?.extraHeader;
  }

  it.each([
    ['перевод строки \\n', 'X-T: 1\nBcc: evil@example.test'],
    ['перевод строки \\r', 'X-T: 1\rBcc: evil@example.test'],
    ['табуляция в значении', 'X-T: a\tb'],
    ['не ASCII в имени', 'X-Тест: 1'],
    ['не ASCII в значении (é)', 'X-T: café'],
    ['без X-', 'Reply-To: evil@example.test'],
    ['имя только X-', 'X-: 1'],
    ['нижний регистр x-', 'x-t: 1'],
    ['пустое имя', ': 1'],
    ['нулевой символ', 'X-T: a\u0000b'],
    ['DEL', 'X-T: a\u007fb'],
    ['C1-символ', 'X-T: a\u009bb'],
    ['901 символ', `X-T: ${'a'.repeat(896)}`],
  ])('%s: отказ с именем переменной, значения нет в тексте', (_label, value) => {
    const text = errorText({ ...fullEnv, SMTP_EXTRA_HEADER: value });

    expect(text).toContain('SMTP_EXTRA_HEADER');
    expect(text).not.toContain('evil@example.test');
    expect(text).not.toContain(PASSWORD);
  });

  it('ровно 900 символов: принимается', () => {
    const value = `X-T: ${'a'.repeat(895)}`;
    expect(value).toHaveLength(900);

    expect(headerOf(value)).toEqual({ name: 'X-T', value: 'a'.repeat(895) });
  });

  it('901 символ: отказ (граница)', () => {
    const value = `X-T: ${'a'.repeat(896)}`;
    expect(value).toHaveLength(901);

    expect(errorText({ ...fullEnv, SMTP_EXTRA_HEADER: value })).toContain('SMTP_EXTRA_HEADER');
  });

  it('двоеточие в значении: значение целиком после первого двоеточия', () => {
    expect(headerOf('X-T: a:b:c')).toEqual({ name: 'X-T', value: 'a:b:c' });
  });

  it('табуляция после двоеточия и пробелы по краям: убираются', () => {
    expect(headerOf('  X-T:\t value  ')).toEqual({ name: 'X-T', value: 'value' });
  });

  it('JSON с кавычками, как у Unisender Go: значение без изменений', () => {
    const json = '{"track_links":0,"track_read":0}';

    expect(headerOf(`X-UNISENDER-GO: ${json}`)).toEqual({ name: 'X-UNISENDER-GO', value: json });
  });
});

describe('tester-task-030: SERVICE_NAME как имя отправителя', () => {
  it.each(['Сервис «Кавычки»', 'Сервис "Двойные"', "O'Neil & Co"])(
    '%j: попадает в имя отправителя как есть',
    (name) => {
      expect(loadConfig({ ...fullEnv, SERVICE_NAME: name }).mail?.fromName).toBe(name);
    },
  );

  it('не задан: имя по умолчанию', () => {
    expect(loadConfig(fullEnv).mail?.fromName).toBe('Сервис');
  });
});

describe('tester-task-030: выбор отправки писем и DEV_LETTERS', () => {
  const devEnv = {
    DATABASE_URL: 'postgres://saas_app:pw@127.0.0.1:5432/saas',
    CABINET_URL: 'https://cabinet.example.test',
  };

  it('production без SMTP: одно предупреждение, без значений настроек', () => {
    const chosen = chooseMailer(loadConfig(productionEnv));

    expect(chosen.mailer).toBeInstanceOf(MemoryMailer);
    expect(typeof chosen.warning).toBe('string');
    expect(chosen.warning?.split('\n')).toHaveLength(1);
    for (const value of Object.values(productionEnv)) {
      if (value.length > 8) {
        expect(chosen.warning).not.toContain(value);
      }
    }
  });

  it('production, SMTP задан и DEV_LETTERS=true: SMTP, страницы писем нет', () => {
    const config = loadConfig({ ...productionEnv, ...fullEnv, DEV_LETTERS: 'true' });
    const chosen = chooseMailer(config);

    expect(config.devLetters).toBe(false);
    expect(chosen.mailer).toBeInstanceOf(SmtpMailer);
    expect(chosen.devLetters).toBeUndefined();
    expect(chosen.warning).toBeUndefined();
  });

  it('production без SMTP, DEV_LETTERS=true: страницы писем нет', () => {
    const config = loadConfig({ ...productionEnv, DEV_LETTERS: 'true' });

    expect(config.devLetters).toBe(false);
    expect(chooseMailer(config).devLetters).toBeUndefined();
  });

  it('разработка, DEV_LETTERS=true, SMTP пустыми строками: заглушка и страница писем есть', () => {
    const empty = Object.fromEntries(required.map((name) => [name, '']));
    const chosen = chooseMailer(loadConfig({ ...devEnv, ...empty, DEV_LETTERS: 'true' }));

    expect(chosen.mailer).toBeInstanceOf(MemoryMailer);
    expect(chosen.devLetters).toBe(chosen.mailer);
  });

  it('каждый вызов даёт новую отправку (нет общей заглушки между приложениями)', () => {
    const first = chooseMailer(loadConfig(devEnv)).mailer;
    const second = chooseMailer(loadConfig(devEnv)).mailer;

    expect(first).not.toBe(second);
  });
});
