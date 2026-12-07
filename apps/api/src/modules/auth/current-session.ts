import type { FastifyRequest } from 'fastify';
import { withoutAccount } from '../../db/index.ts';
import { HttpError } from '../../http-error.ts';
import { findUserById } from '../accounts/users.ts';
import { findActiveSession, sessionIdFromCookieHeader, type ActiveSession } from './sessions.ts';

// Сессия запроса кабинета: читается из базы на каждом запросе (требование 8).

export type CurrentSession = ActiveSession & { email: string };

// Сессия из cookie запроса. Нет cookie, сессии или срок истёк: 401.
// Почта не подтверждена: 403 (требование 14: кабинет закрыт сервером, а не только экраном).
export async function readCurrentSession(request: FastifyRequest): Promise<CurrentSession> {
  const sessionId = sessionIdFromCookieHeader(request.headers.cookie);
  if (sessionId === undefined) {
    throw new HttpError(401, 'unauthorized');
  }
  const found = await withoutAccount(async (tx) => {
    const session = await findActiveSession(tx, sessionId);
    if (session === undefined) {
      return undefined;
    }
    const user = await findUserById(tx, session.userId);
    return user === undefined ? undefined : { session, user };
  });
  if (found === undefined) {
    throw new HttpError(401, 'unauthorized');
  }
  if (!found.user.emailVerified) {
    throw new HttpError(403, 'email_not_verified');
  }
  return { ...found.session, email: found.user.email };
}
