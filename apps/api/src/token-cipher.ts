import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Secret } from './secret.ts';

// Шифрование токенов (ТЗ 9: токены ботов клиентов, позже CRM и Метрики, хранятся
// зашифрованными AES-256-GCM, ключ в переменных окружения). TASK-024.
//
// Вид строки в базе: v1.<nonce>.<метка>.<шифротекст>, части в base64url.
// - nonce 12 байт, новый случайный на каждое шифрование: повтор nonce с тем же ключом
//   в GCM раскрывает данные, поэтому он никогда не берётся из данных или счётчика.
// - метка подлинности 16 байт: без неё изменённая строка расшифровалась бы в мусор молча.
// - контекст (например «client_bots:<id>») входит в проверку подлинности (AAD), но не хранится.
//   Почему: строку токена одного бота нельзя переложить в строку другого бота, она
//   не расшифруется.
// v1: номер формата, чтобы позже сменить алгоритм или ключ без путаницы со старыми строками.

const ALGORITHM = 'aes-256-gcm';
const VERSION = 'v1';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_HEX = /^[0-9a-f]{64}$/i;

// Строка не расшифрована: изменена, другой ключ, другой контекст или не тот вид.
// Текст постоянный: ни строки, ни ключа в нём нет.
export class TokenDecryptError extends Error {
  override name = 'TokenDecryptError';
  constructor() {
    super('токен не расшифрован');
  }
}

export class TokenCipher {
  // Ключ в приватном поле: его не видят ни JSON, ни inspect, ни перебор полей.
  readonly #key: Buffer;

  // key: 32 байта в шестнадцатеричном виде (64 символа). Вид проверяет config.ts при запуске,
  // здесь повторная проверка на случай вызова в обход настроек.
  constructor(key: Secret) {
    const hex = key.reveal();
    if (!KEY_HEX.test(hex)) {
      throw new Error('ключ шифрования должен быть 32 байта в виде 64 шестнадцатеричных символов');
    }
    this.#key = Buffer.from(hex, 'hex');
  }

  encrypt(plain: string, context: string): string {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.#key, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(context, 'utf8'));
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [VERSION, ...[nonce, tag, data].map((value) => value.toString('base64url'))].join('.');
  }

  decrypt(stored: string, context: string): string {
    const [version, ...rest] = stored.split('.');
    const [nonce, tag, data] = rest.map((value) => Buffer.from(value, 'base64url'));
    const wellFormed =
      version === VERSION &&
      rest.length === 3 &&
      nonce?.length === NONCE_BYTES &&
      tag?.length === TAG_BYTES &&
      data !== undefined &&
      data.length > 0;
    if (!wellFormed) {
      throw new TokenDecryptError();
    }
    return this.#open(nonce, tag, data, context);
  }

  // nonce, метка, шифротекст. Ошибка проверки метки или любая другая: одна постоянная ошибка.
  #open(nonce: Buffer, tag: Buffer, data: Buffer, context: string): string {
    try {
      const decipher = createDecipheriv(ALGORITHM, this.#key, nonce, { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(context, 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch {
      throw new TokenDecryptError();
    }
  }
}
