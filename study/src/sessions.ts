import { randomBytes } from 'node:crypto';

// Сессии в памяти (шаг 6): токен -> номер пользователя. Токен выдаётся браузеру в cookie,
// и браузер присылает его с каждым следующим запросом. Так сервер узнаёт, кто пришёл.
// Настоящий сервис хранит сессии в базе и сверяет не сам токен, а его хеш (шаг 7).
const sessions = new Map<string, number>();

// Токен: 32 случайных байта, записанных буквами и цифрами. Угадать его нельзя.
export function createSession(userId: number): string {
  const token = randomBytes(32).toString('base64url');
  sessions.set(token, userId);
  return token;
}

export function findSessionUser(token: string | undefined): number | undefined {
  return token === undefined ? undefined : sessions.get(token);
}

// Достаёт значение cookie session из заголовка Cookie вида "a=1; session=XYZ; b=2".
export function readSessionCookie(cookieHeader: string | undefined): string | undefined {
  const match = cookieHeader?.match(/(?:^|;\s*)session=([^;]+)/);
  return match?.[1];
}

// Только для тестов.
export function clearSessions(): void {
  sessions.clear();
}
