import { randomBytes } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

// Код визита (шаг 9): 16 символов A-Z a-z 0-9. Код попадает в ссылку на бота
// (t.me/бот?start=КОД), поэтому только буквы и цифры: Telegram не пускает другие знаки.
// Способ тот же, что у ключа сайта: байты 248-255 пропускаются для равных шансов символов.
export function generateVisitCode(): string {
  let code = '';
  while (code.length < 16) {
    for (const byte of randomBytes(32)) {
      if (byte >= 248) {
        continue;
      }
      code += ALPHABET.charAt(byte % 62);
      if (code.length === 16) {
        break;
      }
    }
  }
  return code;
}
