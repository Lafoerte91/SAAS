import { describe, expect, it } from 'vitest';
import { inspect } from 'node:util';
import { ConfigError, loadConfig } from '../src/config.ts';

// TASK-024: настройки ботов клиента. Ключ шифрования токенов (AES-256-GCM, 32 байта)
// и публичный адрес сервера для вебхуков (https).

const KEY = 'a1'.repeat(32);
const bots = { BOT_TOKEN_ENCRYPTION_KEY: KEY, PUBLIC_URL: 'https://api.example.test' };

describe('loadConfig: BOT_TOKEN_ENCRYPTION_KEY и PUBLIC_URL', () => {
  it('оба не заданы: боты выключены, сервер запускается, причина названа', () => {
    const config = loadConfig({});

    expect(config.bots).toBeUndefined();
    expect(config.botsDisabledReason).toMatch(/BOT_TOKEN_ENCRYPTION_KEY/);
    expect(config.botsDisabledReason).toMatch(/PUBLIC_URL/);
  });

  it('задан только ключ: боты выключены, в причине недостающий PUBLIC_URL', () => {
    const config = loadConfig({ BOT_TOKEN_ENCRYPTION_KEY: KEY });

    expect(config.bots).toBeUndefined();
    expect(config.botsDisabledReason).toMatch(/PUBLIC_URL/);
    expect(config.botsDisabledReason).not.toMatch(/BOT_TOKEN_ENCRYPTION_KEY/);
  });

  it('задан только адрес: боты выключены, в причине недостающий ключ', () => {
    const config = loadConfig({ PUBLIC_URL: 'https://api.example.test' });

    expect(config.bots).toBeUndefined();
    expect(config.botsDisabledReason).toMatch(/BOT_TOKEN_ENCRYPTION_KEY/);
  });

  it('оба заданы: боты включены, адрес без / на конце, ключ скрыт при выводе', () => {
    const config = loadConfig({ ...bots, PUBLIC_URL: 'https://api.example.test/' });

    expect(config.bots?.publicUrl).toBe('https://api.example.test');
    expect(config.bots?.encryptionKey.reveal()).toBe(KEY);
    expect(config.botsDisabledReason).toBeUndefined();
    expect(JSON.stringify(config)).not.toContain(KEY);
    expect(inspect(config, { depth: 10 })).not.toContain(KEY);
  });

  it.each([
    ['короче 32 байт', 'a1'.repeat(31)],
    ['длиннее 32 байт', 'a1'.repeat(33)],
    ['не шестнадцатеричный', 'zz'.repeat(32)],
    ['base64 вместо hex', 'MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTI='],
  ])('ключ %s: сервер не запускается, ошибка с именем переменной, без значения', (_name, key) => {
    const run = () => loadConfig({ ...bots, BOT_TOKEN_ENCRYPTION_KEY: key });

    expect(run).toThrow(ConfigError);
    expect(run).toThrow(/BOT_TOKEN_ENCRYPTION_KEY/);
    try {
      run();
    } catch (error) {
      expect(String(error)).not.toContain(key);
    }
  });

  it.each([
    'http://api.example.test',
    'api.example.test',
    'https://api.example.test/path',
    'https://user:pw@api.example.test',
    'https://api.example.test/?x=1',
  ])('PUBLIC_URL %s: только https без пути, ошибка с именем переменной', (value) => {
    const run = () => loadConfig({ ...bots, PUBLIC_URL: value });

    expect(run).toThrow(ConfigError);
    expect(run).toThrow(/PUBLIC_URL/);
  });
});
