import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';
import { Secret } from '../src/secret.ts';

// TASK-030: настройки отправки писем по SMTP. Заданы все обязательные: письма уходят
// через SMTP; не задано ни одной: заглушка в памяти; частичный набор: сервер не запускается.

const PASSWORD = 'smtp-key-very-secret-123';

const fullMailEnv = {
  SMTP_HOST: 'smtp.example.test',
  SMTP_PORT: '465',
  SMTP_USER: '123456',
  SMTP_PASSWORD: PASSWORD,
  SMTP_FROM: 'noreply@example.test',
};

// Текст ошибки loadConfig или пустая строка, если ошибки нет.
function configErrorText(env: Record<string, string>): string {
  try {
    loadConfig(env);
    return '';
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error instanceof Error ? error.message : '';
  }
}

describe('loadConfig: настройки писем SMTP', () => {
  it('не задано ни одной: настроек писем нет', () => {
    expect(loadConfig({}).mail).toBeUndefined();
  });

  it('заданы все: хост, порт числом, логин, пароль в Secret, отправитель, имя из SERVICE_NAME', () => {
    const mail = loadConfig({ ...fullMailEnv, SERVICE_NAME: 'Мой сервис' }).mail;

    expect(mail).toMatchObject({
      host: 'smtp.example.test',
      port: 465,
      user: '123456',
      from: 'noreply@example.test',
      fromName: 'Мой сервис',
    });
    expect(mail?.password).toBeInstanceOf(Secret);
    expect(mail?.password.reveal()).toBe(PASSWORD);
    expect(mail?.extraHeader).toBeUndefined();
  });

  it('пароль не виден при выводе настроек', () => {
    const config = loadConfig(fullMailEnv);

    expect(JSON.stringify(config)).not.toContain(PASSWORD);
  });

  it.each(['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM'] as const)(
    'нет %s при остальных: отказ запуска с именем переменной, без значений',
    (name) => {
      const env: Record<string, string> = { ...fullMailEnv };
      delete env[name];

      const text = configErrorText(env);

      expect(text).toContain(name);
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain('smtp.example.test');
    },
  );

  it('задан только SMTP_PASSWORD: отказ запуска без значения пароля', () => {
    const text = configErrorText({ SMTP_PASSWORD: PASSWORD });

    expect(text).toMatch(/SMTP_HOST/);
    expect(text).not.toContain(PASSWORD);
  });

  it('задан только SMTP_EXTRA_HEADER: тоже частичный набор, отказ', () => {
    expect(configErrorText({ SMTP_EXTRA_HEADER: 'X-Test: 1' })).toMatch(/SMTP_HOST/);
  });

  it('пустые значения (как в .env.example) считаются незаданными', () => {
    const empty = {
      SMTP_HOST: '',
      SMTP_PORT: '',
      SMTP_USER: '',
      SMTP_PASSWORD: '',
      SMTP_FROM: '',
      SMTP_EXTRA_HEADER: '',
    };
    expect(loadConfig(empty).mail).toBeUndefined();
  });

  it.each([
    ['SMTP_PORT не число', { SMTP_PORT: 'abc' }, 'SMTP_PORT'],
    ['SMTP_PORT вне диапазона', { SMTP_PORT: '70000' }, 'SMTP_PORT'],
    ['SMTP_FROM не адрес почты', { SMTP_FROM: 'не почта' }, 'SMTP_FROM'],
    ['SMTP_FROM с переводом строки', { SMTP_FROM: 'a@example.test\r\nBcc: x@y.test' }, 'SMTP_FROM'],
    ['SMTP_HOST с пробелом', { SMTP_HOST: 'smtp example' }, 'SMTP_HOST'],
    ['SMTP_USER с переводом строки', { SMTP_USER: '123\r\nAUTH' }, 'SMTP_USER'],
    ['SMTP_PASSWORD с переводом строки', { SMTP_PASSWORD: `${PASSWORD}\nx` }, 'SMTP_PASSWORD'],
  ])('%s: отказ запуска с именем переменной', (_name, change, variable) => {
    const text = configErrorText({ ...fullMailEnv, ...change });

    expect(text).toContain(variable);
    expect(text).not.toContain(PASSWORD);
  });
});

describe('loadConfig: SMTP_EXTRA_HEADER', () => {
  it('«Имя: значение»: разбирается на имя и значение', () => {
    const mail = loadConfig({
      ...fullMailEnv,
      SMTP_EXTRA_HEADER: 'X-Service-Options: {"track_links":0,"track_read":0}',
    }).mail;

    expect(mail?.extraHeader).toEqual({
      name: 'X-Service-Options',
      value: '{"track_links":0,"track_read":0}',
    });
  });

  it.each([
    ['без двоеточия', 'X-Test'],
    ['имя не начинается с X-', 'Bcc: evil@example.test'],
    ['имя с пробелом', 'X Test: 1'],
    ['пустое значение', 'X-Test:   '],
    ['перевод строки в значении', 'X-Test: 1\r\nBcc: evil@example.test'],
    ['не ASCII в значении', 'X-Test: значение'],
    ['длиннее 900 символов', `X-Test: ${'a'.repeat(900)}`],
  ])('%s: отказ запуска без значения в тексте', (_name, header) => {
    const text = configErrorText({ ...fullMailEnv, SMTP_EXTRA_HEADER: header });

    expect(text).toContain('SMTP_EXTRA_HEADER');
    expect(text).not.toContain('evil@example.test');
    expect(text).not.toContain(PASSWORD);
  });
});

// После возврата security (С-1): общие пределы отправленных писем на весь сервер.
describe('loadConfig: MAIL_HOURLY_LIMIT, MAIL_DAILY_LIMIT', () => {
  const withCabinet = {
    DATABASE_URL: 'postgres://saas_app:pw@127.0.0.1:5432/saas',
    CABINET_URL: 'https://app.example.test',
  };

  it('не заданы: 60 писем в час и 300 в сутки', () => {
    expect(loadConfig(withCabinet).cabinet?.mailLimits).toEqual({ hourly: 60, daily: 300 });
  });

  it('заданы: числа из окружения', () => {
    const config = loadConfig({
      ...withCabinet,
      MAIL_HOURLY_LIMIT: '20',
      MAIL_DAILY_LIMIT: '1000',
    });

    expect(config.cabinet?.mailLimits).toEqual({ hourly: 20, daily: 1000 });
  });

  it.each([
    ['MAIL_DAILY_LIMIT', 'abc'],
    ['MAIL_DAILY_LIMIT', '0'],
    ['MAIL_DAILY_LIMIT', '1.5'],
    ['MAIL_DAILY_LIMIT', '100001'],
    ['MAIL_HOURLY_LIMIT', '0'],
    ['MAIL_HOURLY_LIMIT', '10001'],
  ])('%s=%s: отказ запуска с именем переменной', (name, value) => {
    expect(configErrorText({ ...withCabinet, [name]: value })).toContain(name);
  });
});

// Н-3 (security): название сервиса уходит в заголовки письма (тема, имя отправителя).
describe('loadConfig: SERVICE_NAME без переводов строки', () => {
  it.each(['Сервис\nBcc: evil@example.test', 'Сервис\r\nX: 1', 'Сервис\rX'])(
    '%j: отказ запуска с именем переменной, без значения',
    (value) => {
      const text = configErrorText({ SERVICE_NAME: value });

      expect(text).toContain('SERVICE_NAME');
      expect(text).not.toContain('evil@example.test');
    },
  );
});
