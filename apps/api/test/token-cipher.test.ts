import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Secret } from '../src/secret.ts';
import { TokenCipher, TokenDecryptError } from '../src/token-cipher.ts';

// TASK-024: шифрование токенов ботов (ТЗ 9: AES-256-GCM, ключ в переменных окружения).

const key = () => new Secret(randomBytes(32).toString('hex'));
const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const CONTEXT = 'client_bots:11111111-1111-4111-8111-111111111111';

describe('шифрование токенов (AES-256-GCM)', () => {
  it('зашифровал и расшифровал тем же ключом и контекстом: тот же токен', () => {
    const cipher = new TokenCipher(key());
    const stored = cipher.encrypt(TOKEN, CONTEXT);

    expect(stored).not.toContain(TOKEN);
    expect(stored).not.toContain('AAHdqTcv');
    expect(cipher.decrypt(stored, CONTEXT)).toBe(TOKEN);
  });

  it('случайный nonce: один токен дважды даёт разные строки', () => {
    const cipher = new TokenCipher(key());

    expect(cipher.encrypt(TOKEN, CONTEXT)).not.toBe(cipher.encrypt(TOKEN, CONTEXT));
  });

  it('изменённая строка (метка подлинности не сходится): ошибка без токена в тексте', () => {
    const cipher = new TokenCipher(key());
    const stored = cipher.encrypt(TOKEN, CONTEXT);
    const [version, nonce, tag, data] = stored.split('.');
    const flipped = Buffer.from(data ?? '', 'base64url');
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    const tampered = [version, nonce, tag, flipped.toString('base64url')].join('.');

    expect(() => cipher.decrypt(tampered, CONTEXT)).toThrow(TokenDecryptError);
  });

  it('другой контекст (строка другого бота): не расшифровывается', () => {
    const cipher = new TokenCipher(key());
    const stored = cipher.encrypt(TOKEN, CONTEXT);

    expect(() => cipher.decrypt(stored, 'client_bots:другой')).toThrow(TokenDecryptError);
  });

  it('другой ключ: не расшифровывается', () => {
    const stored = new TokenCipher(key()).encrypt(TOKEN, CONTEXT);

    expect(() => new TokenCipher(key()).decrypt(stored, CONTEXT)).toThrow(TokenDecryptError);
  });

  it('строка не того вида: ошибка расшифровки, а не сбой разбора', () => {
    const cipher = new TokenCipher(key());

    for (const bad of ['', 'v1', 'v2.a.b.c', 'v1.a.b', 'v1.!.!.!', 'v1...']) {
      expect(() => cipher.decrypt(bad, CONTEXT), bad).toThrow(TokenDecryptError);
    }
  });

  it('ключ не 32 байта: ошибка при создании', () => {
    expect(() => new TokenCipher(new Secret('ab'.repeat(16)))).toThrow();
    expect(() => new TokenCipher(new Secret('zz'.repeat(32)))).toThrow();
  });

  it('ключ не виден при выводе объекта', () => {
    const secret = key();
    const cipher = new TokenCipher(secret);

    expect(inspect(cipher)).not.toContain(secret.reveal());
    expect(JSON.stringify(cipher)).not.toContain(secret.reveal());
  });
});
