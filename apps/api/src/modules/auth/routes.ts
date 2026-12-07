import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  emailRequestSchema,
  linkTokenRequestSchema,
  loginRequestSchema,
  meResponseSchema,
  registerRequestSchema,
  resetPasswordRequestSchema,
  switchAccountRequestSchema,
  type MeResponse,
} from '@saas/shared';
import { DatabaseError, withAccount, withoutAccount } from '../../db/index.ts';
import { HttpError } from '../../http-error.ts';
import {
  ensureAccountOfUser,
  listAccountsOfUser,
  readRoleInAccount,
} from '../accounts/accounts.ts';
import {
  findLoginCandidate,
  findUserByEmail,
  insertUserIfEmailFree,
  markEmailVerified,
  setPasswordHash,
} from '../accounts/users.ts';
import { readCurrentSession, type CurrentSession } from './current-session.ts';
import { issueEmailToken, useEmailToken } from './email-tokens.ts';
import {
  registrationAttemptLetter,
  resetPasswordLetter,
  verifyEmailLetter,
  type LetterSettings,
} from './letters.ts';
import type { Letter, Mailer } from './mailer.ts';
import { hashPassword, verifyPassword } from './password.ts';
import { RateLimiter, rateLimitKeyOfIp } from './rate-limiter.ts';
import {
  clearedSessionCookie,
  deleteSession,
  deleteUserSessions,
  insertSession,
  sessionCookie,
  sessionIdFromCookieHeader,
  setCurrentAccount,
} from './sessions.ts';

// Маршруты входа в кабинет (ТЗ 6.1, TASK-019). Регистрируются внутри /api (src/api.ts):
// там же проверка Origin и Cache-Control: no-store для всех ответов.
//
// Письма отправляются только после успешного конца транзакции, не из работы withAccount /
// withoutAccount (требование 21): иначе письмо ушло бы по отменённой регистрации.

export type AuthSettings = LetterSettings & { mailer: Mailer };

// Тела запросов входа маленькие. Предел 4 КБ: большое тело (например, массив на 1 МБ)
// отклоняется до разбора JSON и проверки схемой (правило 5 docs/security/TASK-016.md).
const routeOptions = { bodyLimit: 4096 };

const EMAIL_SENT = { status: 'email_sent' } as const;
const OK = { status: 'ok' } as const;

const MINUTE = 60_000;

// Пределы частоты (ТЗ 6.1, требование 15). Вход: считаются неудачи, раздельно по IP и по почте.
// Письма (регистрация, повтор письма, сброс пароля): считается каждый запрос.
// IP берётся из request.ip: заголовку X-Forwarded-For Fastify верит только для TRUST_PROXY.
// Ключ IP: адрес IPv4 или подсеть IPv6 /64 (rateLimitKeyOfIp).
function createLimiters() {
  return {
    loginByIp: new RateLimiter({ limit: 20, windowMs: 15 * MINUTE }),
    loginByEmail: new RateLimiter({ limit: 5, windowMs: 15 * MINUTE }),
    mailByIp: new RateLimiter({ limit: 20, windowMs: 60 * MINUTE }),
    mailByEmail: new RateLimiter({ limit: 5, windowMs: 60 * MINUTE }),
  };
}

type AuthContext = { settings: AuthSettings; limits: ReturnType<typeof createLimiters> };

const tooManyRequests = () => new HttpError(429, 'too_many_requests');
const invalidToken = () => new HttpError(400, 'invalid_token');
const forbidden = () => new HttpError(403, 'forbidden');

export function registerAuthRoutes(api: FastifyInstance, settings: AuthSettings): void {
  const ctx: AuthContext = { settings, limits: createLimiters() };

  api.post('/auth/register', routeOptions, (request) => register(ctx, request));
  api.post('/auth/verify-email', routeOptions, (request, reply) => verifyEmail(request, reply));
  api.post('/auth/resend-verification', routeOptions, (request) =>
    resendVerification(ctx, request),
  );
  api.post('/auth/login', routeOptions, (request, reply) => login(ctx, request, reply));
  api.post('/auth/logout', routeOptions, (request, reply) => logout(request, reply));
  api.post('/auth/request-password-reset', routeOptions, (request) =>
    requestPasswordReset(ctx, request),
  );
  api.post('/auth/reset-password', routeOptions, (request, reply) => resetPassword(request, reply));
  api.get('/me', async (request) => readMe(await readCurrentSession(request)));
  api.post('/me/current-account', routeOptions, (request) => switchAccount(request));
}

// Регистрация. Ответ всегда «письмо отправлено», в том числе если почта занята.
// Шаг 1 (withoutAccount): пользователь и ссылка подтверждения вместе.
// Шаг 2: аккаунт с владельцем (свой withAccount). Сбой между шагами чинит вход (требование 17).
async function register(ctx: AuthContext, request: FastifyRequest) {
  const body = registerRequestSchema.parse(request.body);
  allowLetter(ctx, request.ip, body.email);
  // Хеш считается до транзакции: так соединение с базой не занято на время argon2.
  const passwordHash = await hashPassword(body.password);
  const created = await withoutAccount(async (tx) => {
    const userId = await insertUserIfEmailFree(tx, { email: body.email, passwordHash });
    if (userId === undefined) {
      return undefined;
    }
    return { userId, token: await issueEmailToken(tx, userId, 'verify') };
  });

  if (created === undefined) {
    await sendLetter(ctx, request, registrationAttemptLetter(ctx.settings, body.email));
    return EMAIL_SENT;
  }
  await ensureAccountOfUser(created.userId);
  await sendLetter(ctx, request, verifyEmailLetter(ctx.settings, body.email, created.token));
  return EMAIL_SENT;
}

async function verifyEmail(request: FastifyRequest, reply: FastifyReply) {
  const body = linkTokenRequestSchema.parse(request.body);
  const userId = await withoutAccount(async (tx) => {
    const owner = await useEmailToken(tx, body.token, 'verify');
    if (owner !== undefined) {
      await markEmailVerified(tx, owner);
    }
    return owner;
  });
  if (userId === undefined) {
    throw invalidToken();
  }
  await startSession(request, reply, userId);
  return OK;
}

// Повтор письма подтверждения. Ответ одинаковый: есть почта или нет, подтверждена или нет.
async function resendVerification(ctx: AuthContext, request: FastifyRequest) {
  const body = emailRequestSchema.parse(request.body);
  allowLetter(ctx, request.ip, body.email);
  const token = await withoutAccount(async (tx) => {
    const user = await findUserByEmail(tx, body.email);
    if (user === undefined || user.emailVerified) {
      return undefined;
    }
    return issueEmailToken(tx, user.id, 'verify');
  });
  if (token !== undefined) {
    await sendLetter(ctx, request, verifyEmailLetter(ctx.settings, body.email, token));
  }
  return EMAIL_SENT;
}

// Вход. «Нет почты» и «неверный пароль»: один ответ и одно время (хеш считается всегда).
// «Подтвердите почту» отвечается только после верного пароля: иначе по ответу можно было бы
// узнать, что почта зарегистрирована.
async function login(ctx: AuthContext, request: FastifyRequest, reply: FastifyReply) {
  const body = loginRequestSchema.parse(request.body);
  const { loginByIp, loginByEmail } = ctx.limits;
  const ipKey = rateLimitKeyOfIp(request.ip);
  // Попытка занимает место в обоих счётчиках сразу, до первого await (Н-1, TASK-019).
  // Почему не после проверки пароля: одновременные запросы, пришедшие, пока первый считает
  // хеш, увидели бы пустой счётчик и прошли все. Удачный вход попытку возвращает.
  takeBoth(loginByIp, ipKey, loginByEmail, body.email);
  const user = await findLoginCandidate(body.email);
  const passwordMatches = await verifyPassword(user?.passwordHash, body.password);
  if (user === undefined || !passwordMatches) {
    throw new HttpError(401, 'invalid_credentials');
  }
  loginByIp.forgive(ipKey);
  loginByEmail.forgive(body.email);
  if (!user.emailVerified) {
    throw new HttpError(403, 'email_not_verified');
  }
  await startSession(request, reply, user.id);
  return OK;
}

async function logout(request: FastifyRequest, reply: FastifyReply) {
  const sessionId = sessionIdFromCookieHeader(request.headers.cookie);
  if (sessionId !== undefined) {
    await withoutAccount((tx) => deleteSession(tx, sessionId));
  }
  reply.header('set-cookie', clearedSessionCookie());
  return OK;
}

// Запрос сброса пароля. Ответ одинаковый, есть такая почта или нет.
async function requestPasswordReset(ctx: AuthContext, request: FastifyRequest) {
  const body = emailRequestSchema.parse(request.body);
  allowLetter(ctx, request.ip, body.email);
  const token = await withoutAccount(async (tx) => {
    const user = await findUserByEmail(tx, body.email);
    return user === undefined ? undefined : issueEmailToken(tx, user.id, 'reset');
  });
  if (token !== undefined) {
    await sendLetter(ctx, request, resetPasswordLetter(ctx.settings, body.email, token));
  }
  return EMAIL_SENT;
}

// Новый пароль по ссылке. Ссылка, пароль и удаление всех сессий: одна транзакция
// (требование 6). Затем новая сессия.
async function resetPassword(request: FastifyRequest, reply: FastifyReply) {
  const body = resetPasswordRequestSchema.parse(request.body);
  const userId = await withoutAccount(async (tx) => {
    const owner = await useEmailToken(tx, body.token, 'reset');
    if (owner === undefined) {
      return undefined;
    }
    // Хеш считается после проверки ссылки: на выдуманные токены сервер не тратит argon2.
    await setPasswordHash(tx, owner, await hashPassword(body.password));
    // Ссылка пришла на эту почту, значит, почта подтверждена: иначе после сброса
    // человек получил бы сессию, с которой кабинет всё равно закрыт.
    await markEmailVerified(tx, owner);
    await deleteUserSessions(tx, owner);
    return owner;
  });
  if (userId === undefined) {
    throw invalidToken();
  }
  await startSession(request, reply, userId);
  return OK;
}

// Переключение аккаунта (требование 10). «Не состоит» и «нет такого аккаунта»: один ответ 403.
async function switchAccount(request: FastifyRequest): Promise<MeResponse> {
  const body = switchAccountRequestSchema.parse(request.body);
  const session = await readCurrentSession(request);
  const accountId = body.accountId.toLowerCase();
  const role = await withAccount(accountId, (tx) => readRoleInAccount(tx, session.userId));
  if (role === undefined) {
    throw forbidden();
  }
  try {
    await withoutAccount((tx) => setCurrentAccount(tx, session.idHash, accountId));
  } catch (error) {
    // 23503: членство удалили между проверкой и записью, ссылка в базе не дала записать.
    // Ошибку базы наружу не отдаём, ответ тот же 403.
    if (error instanceof DatabaseError && error.code === '23503') {
      throw forbidden();
    }
    throw error;
  }
  return readMe({ ...session, currentAccountId: accountId });
}

// Ответ /api/me: пользователь, его аккаунты, текущий аккаунт с ролью.
// Схема ответа пропускает только свои поля (хеша пароля в ответе быть не может).
async function readMe(session: CurrentSession): Promise<MeResponse> {
  const accounts = await listAccountsOfUser(session.userId);
  const current = accounts.find((account) => account.accountId === session.currentAccountId);
  return meResponseSchema.parse({
    user: { id: session.userId, email: session.email },
    accounts,
    currentAccount: current ?? null,
  });
}

// Новая сессия после входа, подтверждения почты или сброса пароля (требование 6).
// Прежняя сессия из cookie удаляется. Текущий аккаунт: первый из аккаунтов пользователя.
async function startSession(request: FastifyRequest, reply: FastifyReply, userId: string) {
  const accounts = await ensureAccountOfUser(userId);
  const currentAccountId = accounts[0]?.accountId ?? null;
  const previous = sessionIdFromCookieHeader(request.headers.cookie);
  const sessionId = await withoutAccount(async (tx) => {
    if (previous !== undefined) {
      await deleteSession(tx, previous);
    }
    return insertSession(tx, userId, currentAccountId);
  });
  reply.header('set-cookie', sessionCookie(sessionId));
}

// Предел писем: и по IP, и по почте.
function allowLetter(ctx: AuthContext, ip: string, email: string): void {
  takeBoth(ctx.limits.mailByIp, rateLimitKeyOfIp(ip), ctx.limits.mailByEmail, email);
}

// Учесть событие сразу в счётчике IP и счётчике почты или ответить 429.
// Сначала проверяются оба, и только потом считаются: отклонённый запрос не трогает ни один
// счётчик (Н-2, TASK-019). Иначе запросы, уже отклонённые по IP, добавляли бы ключи почты,
// и один IP заполнил бы словарь, вытесняя чужие счётчики.
// Проверка и запись идут без await между ними, поэтому одновременные запросы их не делят.
function takeBoth(byIp: RateLimiter, ipKey: string, byEmail: RateLimiter, email: string): void {
  if (byIp.isLimited(ipKey) || byEmail.isLimited(email)) {
    throw tooManyRequests();
  }
  byIp.record(ipKey);
  byEmail.record(email);
}

// Сбой отправки не меняет ответ: иначе по ответу было бы видно, отправлялось ли письмо.
// В журнал только постоянный текст: в ошибке сервиса писем бывают адрес и текст письма.
async function sendLetter(ctx: AuthContext, request: FastifyRequest, letter: Letter) {
  try {
    await ctx.settings.mailer.send(letter);
  } catch {
    request.log.error('письмо не отправлено');
  }
}
