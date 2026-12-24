import { randomBytes } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

// Ключ сайта (шаг 8): 24 символа A-Z a-z 0-9. Виджет на сайте клиента присылает его,
// и по нему сервер узнаёт, чей это сайт. Ключ публичный (он виден в коде страницы),
// поэтому он не пароль: он только называет сайт, а не даёт доступ к кабинету.
// Байты 248-255 пропускаем: 248 делится на 62 нацело, и тогда все 62 символа
// выпадают одинаково часто (без пропуска первые символы встречались бы чаще).
export function generateSiteKey(): string {
  let key = '';
  while (key.length < 24) {
    for (const byte of randomBytes(32)) {
      if (byte >= 248) {
        continue;
      }
      key += ALPHABET.charAt(byte % 62);
      if (key.length === 24) {
        break;
      }
    }
  }
  return key;
}
