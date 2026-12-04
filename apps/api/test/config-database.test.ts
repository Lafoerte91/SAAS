import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { ConfigError, loadConfig } from '../src/config.ts';
import { captureLogs } from './helpers/log-capture.ts';

// TASK-014: настройка DATABASE_URL. Строка подключения содержит пароль, поэтому
// ни она, ни пароль не должны попасть ни в текст ошибки, ни в журнал (Т-15).

const PASSWORD = 'Pw-SECRET-7f3a';
const validUrl = `postgres://saas_app:${PASSWORD}@db.internal:6432/saas`;

function databaseOf(url: string) {
  const database = loadConfig({ DATABASE_URL: url }).database;
  if (database === undefined) {
    throw new Error('ожидались настройки базы');
  }
  return database;
}

function errorTextOf(env: Record<string, string>): string {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error instanceof Error ? `${error.message} ${error.stack ?? ''}` : String(error);
  }
  throw new Error('ожидалась ошибка настроек');
}

describe('loadConfig: DATABASE_URL', () => {
  it('не задан: настроек базы нет, сервер может запуститься без базы', () => {
    expect(loadConfig({}).database).toBeUndefined();
    expect(loadConfig({ DATABASE_URL: '' }).database).toBeUndefined();
  });

  it('разбирает адрес на части: узел, порт, пользователь, база', () => {
    const database = databaseOf(validUrl);

    expect(database.host).toBe('db.internal');
    expect(database.port).toBe(6432);
    expect(database.user).toBe('saas_app');
    expect(database.database).toBe('saas');
    expect(database.password.reveal()).toBe(PASSWORD);
  });

  it('порт по умолчанию 5432, схема postgresql:// тоже принимается', () => {
    expect(databaseOf(`postgresql://saas_app:${PASSWORD}@db/saas`).port).toBe(5432);
  });

  it('символы в пароле и имени, закодированные %, раскодируются', () => {
    const database = databaseOf('postgres://saas%40app:p%40ss%2Fw%3Ard@db/saas');

    expect(database.user).toBe('saas@app');
    expect(database.password.reveal()).toBe('p@ss/w:rd');
  });

  it.each([
    ['не адрес', `not a url ${PASSWORD}`],
    ['чужая схема', `mysql://saas_app:${PASSWORD}@db/saas`],
    ['без пользователя', `postgres://:${PASSWORD}@db/saas`],
    ['без пароля', 'postgres://saas_app@db/saas'],
    ['без имени базы', `postgres://saas_app:${PASSWORD}@db/`],
    ['с параметрами после ?', `postgres://saas_app:${PASSWORD}@db/saas?sslmode=disable`],
    ['неверный %-код в пароле', 'postgres://saas_app:Pw-SECRET-%zz@db/saas'],
  ])('%s: ошибка с именем переменной, без значения и пароля', (_name, url) => {
    const text = errorTextOf({ DATABASE_URL: url });

    expect(text).toContain('DATABASE_URL');
    expect(text).not.toContain('Pw-SECRET');
    expect(text).not.toContain('saas_app');
    expect(text).not.toContain('db/saas');
  });
});

describe('пароль базы не попадает в вывод', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('JSON, строка и inspect настроек не показывают пароль', () => {
    const config = loadConfig({ DATABASE_URL: validUrl });

    expect(JSON.stringify(config)).not.toContain(PASSWORD);
    expect(String(config.database?.password)).not.toContain(PASSWORD);
    expect(`${config.database?.password}`).not.toContain(PASSWORD);
    expect(inspect(config, { depth: 10, showHidden: true })).not.toContain(PASSWORD);
  });

  it('журнал сервера: настройки целиком не показывают пароль и строку подключения', () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    const config = loadConfig({ DATABASE_URL: validUrl });

    app.log.info({ config }, 'настройки');
    app.log.info({ database: config.database }, 'база');

    expect(logs.lines.length).toBe(2);
    expect(logs.text()).not.toContain(PASSWORD);
    expect(logs.text()).not.toContain(validUrl);
  });
});
