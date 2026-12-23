import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';
import { PRODUCTION_KEY as KEY, productionEnv } from './helpers/production-env.ts';

// TASK-026: при NODE_ENV=production сервер не запускается без настроек боевого сервера.
// Без них он молча работал бы урезанным: без базы, без кабинета, без ботов
// или с общим пределом частоты на один IP (адрес прокси).

const required = [
  'DATABASE_URL',
  'CABINET_URL',
  'CABINET_ORIGINS',
  'PUBLIC_URL',
  'BOT_TOKEN_ENCRYPTION_KEY',
  'TRUST_PROXY',
];

function configError(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      return error;
    }
    throw error;
  }
  throw new Error('loadConfig не бросил ошибку');
}

describe('loadConfig: NODE_ENV=production', () => {
  it('все настройки заданы: сервер запускается, отметка production, боты включены', () => {
    const config = loadConfig(productionEnv);

    expect(config.production).toBe(true);
    expect(config.bots?.publicUrl).toBe('https://app.example.test');
    expect(config.trustProxy).toEqual(['172.31.240.10']);
  });

  it('без NODE_ENV=production отметки нет', () => {
    expect(loadConfig({}).production).toBe(false);
    expect(loadConfig({ NODE_ENV: 'development' }).production).toBe(false);
  });

  it.each(required)('не задана %s: понятная ошибка с её именем', (name) => {
    const env: Record<string, string | undefined> = { ...productionEnv };
    delete env[name];

    const error = configError(env);

    expect(error.message).toContain(name);
    expect(error.message).toMatch(/NODE_ENV=production/);
  });

  it('пустое значение (строка `NAME=` в .env) считается незаданным', () => {
    const error = configError({ ...productionEnv, TRUST_PROXY: '' });
    expect(error.message).toContain('TRUST_PROXY');
  });

  it('TRUST_PROXY из одних запятых: пустой список, тоже ошибка', () => {
    const error = configError({ ...productionEnv, TRUST_PROXY: ' , ' });
    expect(error.message).toContain('TRUST_PROXY');
  });

  it('не задано ничего: в ошибке перечислены все обязательные переменные', () => {
    const error = configError({ NODE_ENV: 'production' });
    for (const name of required) {
      expect(error.message).toContain(name);
    }
  });

  it('CABINET_URL не https: ошибка', () => {
    const error = configError({ ...productionEnv, CABINET_URL: 'http://app.example.test' });
    expect(error.message).toContain('CABINET_URL');
    expect(error.message).toMatch(/https/);
  });

  it('значения секретов в текст ошибки не попадают', () => {
    const env: Record<string, string | undefined> = { ...productionEnv };
    delete env['TRUST_PROXY'];

    const error = configError(env);

    expect(error.message).not.toContain(KEY);
    expect(error.message).not.toContain('pw@');
  });

  it('DEV_LETTERS=true на боевом сервере не действует', () => {
    expect(loadConfig({ ...productionEnv, DEV_LETTERS: 'true' }).devLetters).toBe(false);
  });
});

// TASK-034 (перенос из TASK-026, наблюдение tester 2): опечатка в NODE_ENV не должна
// молча включать режим разработки на боевом сервере.
describe('loadConfig: неизвестное значение NODE_ENV', () => {
  it.each(['Production', ' production', 'production ', 'prod', 'staging'])(
    'NODE_ENV=%j: ошибка настроек с именем переменной',
    (value) => {
      const error = configError({ ...productionEnv, NODE_ENV: value });
      expect(error.message).toContain('NODE_ENV');
    },
  );

  it.each(['production', 'development', 'test'])('NODE_ENV=%s принимается', (value) => {
    expect(() => loadConfig({ ...productionEnv, NODE_ENV: value })).not.toThrow();
  });

  it('NODE_ENV не задан или пустой: режим разработки, как раньше', () => {
    expect(loadConfig({}).production).toBe(false);
    expect(loadConfig({ NODE_ENV: '' }).production).toBe(false);
  });
});
