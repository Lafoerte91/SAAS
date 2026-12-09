import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';
import { PRODUCTION_KEY, productionEnv } from './helpers/production-env.ts';

// tester, TASK-026: проверка настроек боевого сервера (NODE_ENV=production).
// Ошибка называет именно недостающие переменные, http вместо https отклоняется,
// ключ шифрования неверного вида не принимается, DEV_LETTERS на боевом не действует,
// а в разработке всё работает по-прежнему.

const required = [
  'DATABASE_URL',
  'CABINET_URL',
  'CABINET_ORIGINS',
  'PUBLIC_URL',
  'BOT_TOKEN_ENCRYPTION_KEY',
  'TRUST_PROXY',
] as const;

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

// Переменные, названные в тексте ошибки (строки вида «  NAME: ...»).
function namesInError(error: ConfigError): string[] {
  return error.message
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(':')[0] ?? '');
}

function without(name: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...productionEnv };
  delete env[name];
  return env;
}

describe('tester-task-026: production, по одной недостающей настройке', () => {
  it.each(required)('нет %s: в ошибке ровно она, другие не названы', (name) => {
    const error = configError(without(name));

    expect(namesInError(error)).toEqual([name]);
  });

  it.each(required)('%s пустая строка: та же ошибка с её именем', (name) => {
    const error = configError({ ...productionEnv, [name]: '' });

    expect(namesInError(error)).toEqual([name]);
  });

  it('CABINET_ORIGINS из одних запятых: пустой список, тоже ошибка', () => {
    const error = configError({ ...productionEnv, CABINET_ORIGINS: ' , ,' });

    expect(error.message).toContain('CABINET_ORIGINS');
  });

  it('все обязательные отсутствуют: перечислены все шесть, по одному разу', () => {
    const error = configError({ NODE_ENV: 'production' });

    expect(namesInError(error).sort()).toEqual([...required].sort());
  });

  it('отсутствуют две: названы обе и только они', () => {
    const env = without('PUBLIC_URL');
    delete env['TRUST_PROXY'];

    expect(namesInError(configError(env)).sort()).toEqual(['PUBLIC_URL', 'TRUST_PROXY']);
  });
});

describe('tester-task-026: production, только https', () => {
  it.each(['http://app.example.test', 'http://app.example.test:8443'])(
    'CABINET_URL=%s отклоняется',
    (url) => {
      const error = configError({ ...productionEnv, CABINET_URL: url });

      expect(error.message).toContain('CABINET_URL');
      expect(error.message).toMatch(/https/);
    },
  );

  it.each(['http://app.example.test', 'http://app.example.test:8080', 'ftp://app.example.test'])(
    'PUBLIC_URL=%s отклоняется',
    (url) => {
      const error = configError({ ...productionEnv, PUBLIC_URL: url });

      expect(error.message).toContain('PUBLIC_URL');
      expect(error.message).not.toContain(url);
    },
  );

  it('PUBLIC_URL на http отклоняется и в разработке (Telegram требует https)', () => {
    const error = configError({ PUBLIC_URL: 'http://app.example.test' });

    expect(error.message).toContain('PUBLIC_URL');
  });

  it('https с портом принимается', () => {
    const config = loadConfig({
      ...productionEnv,
      CABINET_URL: 'https://app.example.test:8443',
      CABINET_ORIGINS: 'https://app.example.test:8443',
      PUBLIC_URL: 'https://app.example.test:8443',
    });

    expect(config.cabinet?.url).toBe('https://app.example.test:8443');
    expect(config.bots?.publicUrl).toBe('https://app.example.test:8443');
  });
});

describe('tester-task-026: ключ шифрования неверного вида', () => {
  it.each([
    ['63 символа', 'a'.repeat(63)],
    ['65 символов', 'a'.repeat(65)],
    ['не шестнадцатеричные символы', 'g'.repeat(64)],
    ['base64 вместо hex', 'q83vEjRWeJA='.padEnd(64, 'Z')],
    ['hex с пробелом внутри', `${'a'.repeat(32)} ${'a'.repeat(31)}`],
  ])('%s: ошибка с именем переменной, значение в текст не попадает', (_label, value) => {
    const error = configError({ ...productionEnv, BOT_TOKEN_ENCRYPTION_KEY: value });

    expect(error.message).toContain('BOT_TOKEN_ENCRYPTION_KEY');
    expect(error.message).not.toContain(value);
  });

  it('ключ неверного вида в разработке тоже ошибка (не молча «боты выключены»)', () => {
    const error = configError({ BOT_TOKEN_ENCRYPTION_KEY: 'короткий' });

    expect(error.message).toContain('BOT_TOKEN_ENCRYPTION_KEY');
  });

  it('ключ с пробелами по краям и в верхнем регистре принимается', () => {
    const upper = PRODUCTION_KEY.toUpperCase();
    const config = loadConfig({ ...productionEnv, BOT_TOKEN_ENCRYPTION_KEY: `  ${upper}  ` });

    expect(config.bots?.encryptionKey.reveal()).toBe(upper);
  });
});

describe('tester-task-026: DEV_LETTERS', () => {
  it('production + DEV_LETTERS=true: маршрут писем не включается', () => {
    expect(loadConfig({ ...productionEnv, DEV_LETTERS: 'true' }).devLetters).toBe(false);
  });

  it('production + DEV_LETTERS=false: тоже выключен', () => {
    expect(loadConfig({ ...productionEnv, DEV_LETTERS: 'false' }).devLetters).toBe(false);
  });

  it('разработка + DEV_LETTERS=true: включается, как раньше', () => {
    expect(loadConfig({ DEV_LETTERS: 'true' }).devLetters).toBe(true);
    expect(loadConfig({ NODE_ENV: 'development', DEV_LETTERS: 'true' }).devLetters).toBe(true);
  });
});

describe('tester-task-026: разработка (не production) — прежнее поведение', () => {
  it('без единой переменной сервер настраивается, отметки production нет', () => {
    const config = loadConfig({});

    expect(config.production).toBe(false);
    expect(config.database).toBeUndefined();
    expect(config.cabinet).toBeUndefined();
    expect(config.trustProxy).toEqual([]);
    expect(config.bots).toBeUndefined();
    expect(config.botsDisabledReason).toContain('BOT_TOKEN_ENCRYPTION_KEY');
  });

  it('CABINET_URL на http в разработке разрешён', () => {
    const config = loadConfig({
      NODE_ENV: 'development',
      DATABASE_URL: 'postgres://saas_app:pw@127.0.0.1:5432/saas',
      CABINET_URL: 'http://127.0.0.1:5173',
    });

    expect(config.cabinet?.url).toBe('http://127.0.0.1:5173');
    expect(config.cabinet?.origins).toEqual(['http://127.0.0.1:5173']);
  });

  it('NODE_ENV=test: не production, обязательных настроек нет', () => {
    expect(loadConfig({ NODE_ENV: 'test' }).production).toBe(false);
  });

  it('полный набор боевых настроек без NODE_ENV: тоже работает, но не production', () => {
    const env = without('NODE_ENV');

    const config = loadConfig(env);

    expect(config.production).toBe(false);
    expect(config.trustProxy).toEqual(['172.31.240.10']);
  });
});
