import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { tokenContext } from '../src/modules/bots/client-bots.ts';
import { Secret } from '../src/secret.ts';
import { TokenCipher, TokenDecryptError } from '../src/token-cipher.ts';

// TASK-024, tester: шифрование токенов ботов. Подмена каждой части строки, связанные
// данные (номер бота), ключ не того вида, случайный nonce.

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const BOT_A = '11111111-1111-4111-8111-111111111111';
const BOT_B = '22222222-2222-4222-8222-222222222222';

const newCipher = () => new TokenCipher(new Secret(randomBytes(32).toString('hex')));

// Поменять один бит в части строки (1 nonce, 2 метка, 3 шифротекст).
function flip(stored: string, part: 1 | 2 | 3, byte = 0): string {
  const parts = stored.split('.');
  const bytes = Buffer.from(parts[part] ?? '', 'base64url');
  bytes[byte] = (bytes[byte] ?? 0) ^ 0x01;
  parts[part] = bytes.toString('base64url');
  return parts.join('.');
}

function decryptError(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
  }
  throw new Error('ошибки не было');
}

describe('шифрование: подмена строки', () => {
  it.each([
    ['nonce, первый байт', 1, 0],
    ['nonce, последний байт', 1, 11],
    ['метка, первый байт', 2, 0],
    ['метка, последний байт', 2, 15],
    ['шифротекст, первый байт', 3, 0],
    ['шифротекст, последний байт', 3, TOKEN.length - 1],
  ] as const)('%s: TokenDecryptError, токена в ошибке нет', (_name, part, byte) => {
    const cipher = newCipher();
    const stored = cipher.encrypt(TOKEN, tokenContext(BOT_A));

    const error = decryptError(() => cipher.decrypt(flip(stored, part, byte), tokenContext(BOT_A)));

    expect(error).toBeInstanceOf(TokenDecryptError);
    expect(error.message).not.toContain('AAHdqTcv');
    expect(String(error.stack)).not.toContain('AAHdqTcv');
    expect(error.cause).toBeUndefined();
  });

  it('укороченная метка, укороченный nonce, обрезанный шифротекст: ошибка расшифровки', () => {
    const cipher = newCipher();
    const stored = cipher.encrypt(TOKEN, tokenContext(BOT_A));
    const [version, nonce, tag, data] = stored.split('.');
    const shorten = (value: string | undefined, bytes: number) =>
      Buffer.from(value ?? '', 'base64url')
        .subarray(0, bytes)
        .toString('base64url');

    const variants = [
      [version, nonce, shorten(tag, 12), data].join('.'),
      [version, shorten(nonce, 8), tag, data].join('.'),
      [version, nonce, tag, shorten(data, 10)].join('.'),
      [version, nonce, tag, data, 'лишнее'].join('.'),
      [version, nonce, data, tag].join('.'),
      ['V1', nonce, tag, data].join('.'),
    ];
    for (const variant of variants) {
      expect(() => cipher.decrypt(variant, tokenContext(BOT_A)), variant).toThrow(
        TokenDecryptError,
      );
    }
  });

  it('строка одного бота, подставленная другому боту (AAD): не расшифровывается', () => {
    const cipher = newCipher();
    const ofA = cipher.encrypt(TOKEN, tokenContext(BOT_A));

    expect(() => cipher.decrypt(ofA, tokenContext(BOT_B))).toThrow(TokenDecryptError);
    expect(() => cipher.decrypt(ofA, '')).toThrow(TokenDecryptError);
    expect(cipher.decrypt(ofA, tokenContext(BOT_A))).toBe(TOKEN);
  });
});

describe('шифрование: случайность', () => {
  it('два шифрования одного токена: разные nonce, метки и шифротексты; оба расшифровываются', () => {
    const cipher = newCipher();
    const context = tokenContext(BOT_A);

    const first = cipher.encrypt(TOKEN, context).split('.');
    const second = cipher.encrypt(TOKEN, context).split('.');

    expect(first[0]).toBe('v1');
    expect(first[1]).not.toBe(second[1]);
    expect(first[2]).not.toBe(second[2]);
    expect(first[3]).not.toBe(second[3]);
    expect(Buffer.from(first[1] ?? '', 'base64url')).toHaveLength(12);
    expect(Buffer.from(first[2] ?? '', 'base64url')).toHaveLength(16);
    expect(cipher.decrypt(first.join('.'), context)).toBe(TOKEN);
    expect(cipher.decrypt(second.join('.'), context)).toBe(TOKEN);
  });

  it('сто шифрований: все nonce разные', () => {
    const cipher = newCipher();
    const nonces = new Set(
      Array.from({ length: 100 }, () => cipher.encrypt(TOKEN, 'c').split('.')[1]),
    );

    expect(nonces.size).toBe(100);
  });

  it('юникод в открытом тексте и контексте: туда и обратно без потерь', () => {
    const cipher = newCipher();
    const text = 'токен 🔐 ẞ';

    expect(cipher.decrypt(cipher.encrypt(text, 'контекст 🔑'), 'контекст 🔑')).toBe(text);
  });
});

describe('шифрование: ключ', () => {
  it.each([
    ['пустой', ''],
    ['63 символа', 'a'.repeat(63)],
    ['65 символов', 'a'.repeat(65)],
    ['16 байт', 'ab'.repeat(16)],
    ['64 байта', 'ab'.repeat(64)],
    ['не hex', 'g'.repeat(64)],
    ['base64 32 байт', randomBytes(32).toString('base64')],
    ['пробелы вокруг', ` ${'a'.repeat(64)} `],
    ['пробел внутри', `${'a'.repeat(32)} ${'a'.repeat(31)}`],
  ])('%s: ошибка при создании, ключа в тексте ошибки нет', (_name, key) => {
    const error = decryptError(() => new TokenCipher(new Secret(key)));

    expect(error).toBeInstanceOf(Error);
    if (key.trim().length > 4) {
      expect(error.message).not.toContain(key.trim());
    }
  });

  it('64 hex-символа в верхнем регистре: ключ принят, работает как тот же ключ в нижнем', () => {
    const hex = randomBytes(32).toString('hex');
    const lower = new TokenCipher(new Secret(hex));
    const upper = new TokenCipher(new Secret(hex.toUpperCase()));

    expect(upper.decrypt(lower.encrypt(TOKEN, 'c'), 'c')).toBe(TOKEN);
  });
});
