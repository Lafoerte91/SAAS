import type { FastifyRequest } from 'fastify';
import { HttpError } from '../../http-error.ts';
import { RateLimiter, type RateLimit } from './rate-limiter.ts';
import { hashSecretToken } from './secret-token.ts';
import { sessionIdFromCookieHeader } from './sessions.ts';

// Общий предел частоты запросов кабинета на сессию (TASK-027): все запросы /api с cookie
// сессии, и изменяющие, и GET. Защищает базу от потока запросов одной вошедшей сессии
// (свой сотрудник по ошибке или украденная cookie).
//
// Ключ: хеш идентификатора сессии из cookie, без запроса к базе. Значение cookie не того
// вида не считается (у такого запроса и так будет 401). Запросы без cookie (вход,
// регистрация, письма) этим пределом не считаются: у них свои пределы по IP и почте.
// Память ограничена, как у всех пределов (rate-limiter.ts): тот, кто пришлёт больше 100 000
// разных cookie за минуту, может сбросить чужие счётчики, но закрыть ими чужую сессию нельзя.

// 600 в минуту: 10 запросов в секунду. Опрос чата раз в 5 с это 12 запросов в минуту
// на вкладку, 10 вкладок 120; остальной запас на переходы по страницам и ответы.
export const defaultCabinetLimit: RateLimit = { limit: 600, windowMs: 60_000 };

// Адреса вне предела. «Кто я» (GET /api/me): кабинет спрашивает его при открытии страницы,
// и 429 здесь кабинет понял бы как «не вошёл» и увёл бы на вход. Выход: выйти можно всегда.
const exempt = new Set(['GET /api/me', 'POST /api/auth/logout']);

export function sessionRateLimitHook(settings: RateLimit = defaultCabinetLimit) {
  const limiter = new RateLimiter(settings);
  return async (request: FastifyRequest) => {
    if (exempt.has(`${request.method} ${request.routeOptions.url ?? ''}`)) {
      return;
    }
    const sessionId = sessionIdFromCookieHeader(request.headers.cookie);
    if (sessionId === undefined) {
      return;
    }
    if (!limiter.take(hashSecretToken(sessionId))) {
      throw new HttpError(429, 'too_many_requests');
    }
  };
}
