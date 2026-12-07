import { createHash, randomBytes } from 'node:crypto';
import { linkTokenSchema } from '@saas/shared';

// Случайные секреты: идентификатор сессии в cookie и токен ссылки из письма
// (требования 5 и 12 docs/security/TASK-014.md). 32 байта в виде base64url (43 символа).
// В базе лежит только SHA-256: утечка таблицы не даёт ни войти, ни пройти по ссылке.
// Почему SHA-256, а не argon2: секрет случайный и длинный, перебирать его бессмысленно,
// а быстрый хеш позволяет искать строку по нему на каждом запросе.

// Вид секрета: тот же, что у токена ссылки в общих схемах.
export const secretTokenSchema = linkTokenSchema;

export function newSecretToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashSecretToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
