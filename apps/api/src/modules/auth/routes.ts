import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  emailRequestSchema,
  linkTokenRequestSchema,
  loginRequestSchema,
  meResponseSchema,
  publicSettingsResponseSchema,
  registerRequestSchema,
  resetPasswordRequestSchema,
  switchAccountRequestSchema,
  type MeResponse,
  type PublicSettingsResponse,
} from '@saas/shared';
import { DatabaseError, withAccount, withoutAccount } from '../../db/index.ts';
import { defaultMailLimits, type MailLimits } from '../../config.ts';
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
import { registerDevLettersRoute } from './dev-letters.ts';
import { mailErrorSummary, type Letter, type Mailer, type MemoryMailer } from './mailer.ts';
import { hashPassword, prepareDummyHash, verifyPassword } from './password.ts';
import { RateLimiter, rateLimitKeyOfIp } from './rate-limiter.ts';
import { ServerLetterBudget } from './server-letter-budget.ts';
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

export type AuthSettings = LetterSettings & {
  mailer: Mailer;
  // Задан: маршрут разработки GET /api/dev/letters показывает письма этой заглушки.
  // server.ts задаёт его только при DEV_LETTERS=true и не при NODE_ENV=production.
  devLetters?: MemoryMailer;
  // Общие пределы отправленных писем на сервер (server-letter-budget.ts). Не задано: по умолчанию.
  mailLimits?: MailLimits;
  // Политика обработки данных (TASK-032): адрес для ссылки у галочки согласия и редакция,
  // которая записывается у пользователя при регистрации. Не заданы: null.
  privacyPolicyUrl?: string;
  privacyPolicyVersion?: string;
};

// Тела запросов входа маленькие. Предел 4 КБ: большое тело (например, массив на 1 МБ)
// отклоняется до разбора JSON и проверки схемой (правило 5 docs/security/TASK-016.md).
const routeOptions = { bodyLimit: 4096 };

const EMAIL_SENT = { status: 'email_sent' } as const;
const OK = { status: 'ok' } as const;

const MINUTE = 60_000;

// Пределы частоты (ТЗ 6.1, требование 15). Вход: считаются неудачи, раздельно по IP и по почте.
// Письма (регистрация, повтор письма, сброс пароля): считается каждый запрос.
// Кроме пределов по IP и почте, общий предел писем на весь сервер (Л-6, TASK-019): тысячи
// подсетей IPv6 у одного человека иначе дали бы рассылку писем сервиса на чужие адреса.
// 200 запросов в час с запасом выше ожидаемого числа регистраций первой версии. Сами письма
// дополнительно ограничены общим пределом в час и в сутки (ServerLetterBudget, TASK-030).
// IP берётся из request.ip: заголовку X-Forwarded-For Fastify верит только для TRUST_PROXY.
// Ключ IP: адрес IPv4 или подсеть IPv6 /64 (rateLimitKeyOfIp).
function createLimiters() {
  return {
    loginByIp: new RateLimiter({ limit: 20, windowMs: 15 * MINUTE }),
    loginByEmail: new RateLimiter({ limit: 5, windowMs: 15 * MINUTE }),
    mailByIp: new RateLimiter({ limit: 20, windowMs: 60 * MINUTE }),
    mailByEmail: new RateLimiter({ limit: 5, windowMs: 60 * MINUTE }),
    mailOnServer: new RateLimiter({ limit: 200, windowMs: 60 * MINUTE }),
  };
}

type AuthContext = {
  settings: AuthSettings;
  limits: ReturnType<typeof createLimiters>;
  letterBudget: ServerLetterBudget;
};

const tooManyRequests = () => new HttpError(429, 'too_many_requests');
const invalidToken = () => new HttpError(400, 'invalid_token');
const forbidden = () => new HttpError(403, 'forbidden');

// Один ключ на весь сервер для общего предела писем.
const WHOLE_SERVER = 'server';

export function registerAuthRoutes(api: FastifyInstance, settings: AuthSettings): void {
  const ctx: AuthContext = {
    settings,
    limits: createLimiters(),
    letterBudget: new ServerLetterBudget(settings.mailLimits ?? defaultMailLimits),
  };
  // Фиктивный хеш для входа считается сразу при запуске, а не при первом входе (Л-3).
  prepareDummyHash();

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
  api.get('/public-settings', async () => publicSettings(settings));
  api.get('/me', async (request) => readMe(await readCurrentSession(request)));
  api.post('/me/current-account', routeOptions, (request) => switchAccount(request));
  if (settings.devLetters !== undefined) {
    registerDevLettersRoute(api, settings.devLetters);
  }
}

// Регистрация. Ответ всегда «письмо отправлено», в том числе если почта занята.
// Шаг 1 (withoutAccount): пользователь и ссылка подтверждения вместе.
// Шаг 2: аккаунт с владельцем (свой withAccount). Сбой между шагами чинит вход (требование 17).
// Согласие с политикой (TASK-032) проверяет схема, до любого обращения к базе: ответ без
// согласия одинаковый для свободной и занятой почты. Редакция политики из настроек сервера.
async function register(ctx: AuthContext, request: FastifyRequest) {
  const body = registerRequestSchema.parse(request.body);
  allowLetter(ctx, request.ip, body.email);
  // Хеш считается до транзакции: так соединение с базой не занято на время argon2.
  const passwordHash = await hashPassword(body.password);
  const consent = { policyVersion: ctx.settings.privacyPolicyVersion ?? null };
  const created = await withoutAccount(async (tx) => {
    const userId = await insertUserIfEmailFree(tx, { email: body.email, passwordHash, consent });
    if (userId === undefined) {
      return undefined;
    }
    return { userId, token: await issueEmailToken(tx, userId, 'verify') };
  });

  if (created === undefined) {
    sendLetter(ctx, request, registrationAttemptLetter(ctx.settings, body.email));
    return EMAIL_SENT;
  }
  await ensureAccountOfUser(created.userId);
  sendLetter(ctx, request, verifyEmailLetter(ctx.settings, body.email, created.token));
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
    sendLetter(ctx, request, verifyEmailLetter(ctx.settings, body.email, token));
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
  // «= 0» только для проверки типов: takeAll возвращает по началу окна на каждый счётчик.
  const [ipWindow = 0, emailWindow = 0] = takeAll([
    [loginByIp, ipKey],
    [loginByEmail, body.email],
  ]);
  const user = await findLoginCandidate(body.email);
  const passwordMatches = await verifyPassword(user?.passwordHash, body.password);
  if (user === undefined || !passwordMatches) {
    throw new HttpError(401, 'invalid_credentials');
  }
  loginByIp.forgive(ipKey, ipWindow);
  loginByEmail.forgive(body.email, emailWindow);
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
    sendLetter(ctx, request, resetPasswordLetter(ctx.settings, body.email, token));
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
    // Цена: в отличие от регистрации, argon2 считается внутри транзакции, и соединение
    // с базой занято на это время (десятки миллисекунд). Принято: дойти сюда можно только
    // с настоящей ссылкой из письма, а гашение ссылки, пароль и удаление сессий должны
    // быть одной транзакцией (требование 6). Вынести хеш до транзакции значило бы считать
    // его и для выдуманных токенов.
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

// Публичные настройки для страниц без входа (TASK-032): адрес и редакция политики.
// Без сессии и без базы, только значения из настроек сервера, секретов здесь нет.
// Схема ответа ещё раз проверяет, что адрес https.
function publicSettings(settings: AuthSettings): PublicSettingsResponse {
  return publicSettingsResponseSchema.parse({
    privacyPolicyUrl: settings.privacyPolicyUrl ?? null,
    privacyPolicyVersion: settings.privacyPolicyVersion ?? null,
  });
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

// Предел писем: по IP, по почте и общий на весь сервер.
function allowLetter(ctx: AuthContext, ip: string, email: string): void {
  const { mailByIp, mailByEmail, mailOnServer } = ctx.limits;
  takeAll([
    [mailByIp, rateLimitKeyOfIp(ip)],
    [mailByEmail, email],
    [mailOnServer, WHOLE_SERVER],
  ]);
}

// Учесть событие сразу во всех счётчиках или ответить 429. Возвращает начала окон,
// в которых событие учтено (по порядку счётчиков), для forgive.
// Сначала проверяются все, и только потом считаются: отклонённый запрос не трогает ни один
// счётчик (Н-2, TASK-019). Иначе запросы, уже отклонённые по IP, добавляли бы ключи почты,
// и один IP заполнил бы словарь, вытесняя чужие счётчики.
// Проверка и запись идут без await между ними, поэтому одновременные запросы их не делят.
function takeAll(counters: [RateLimiter, string][]): number[] {
  if (counters.some(([limiter, key]) => limiter.isLimited(key))) {
    throw tooManyRequests();
  }
  return counters.map(([limiter, key]) => limiter.record(key));
}

// Письмо уходит в фоне: ответ не ждёт отправки (TASK-030). Почему: SMTP-сервер отвечает
// сотни миллисекунд, а при сбое до предела времени (smtp-mailer.ts). Письмо сброса пароля
// уходит, только если пользователь есть, поэтому по времени ответа было бы видно, есть ли он
// и удалась ли отправка. Сбой отправки ответ тоже не меняет.
// Цена: письмо, не отправленное к моменту остановки сервера, теряется; человек запросит
// его повторно (повтор письма, «Забыли пароль»).
// В журнал постоянный текст и только коды ошибки (mailErrorSummary): в тексте ошибки сервиса
// писем бывают адрес и куски письма.
//
// Общий предел писем исчерпан: письмо не уходит, ответ тот же (иначе по ответу было бы видно,
// что письмо должно было уйти, то есть что пользователь есть). Предупреждение в журнал
// один раз за окно, без адресов: оператор видит, что письма перестали уходить.
function sendLetter(ctx: AuthContext, request: FastifyRequest, letter: Letter): void {
  const decision = ctx.letterBudget.take();
  if (!decision.allowed) {
    if (decision.warn) {
      request.log.warn(
        { mailLimit: decision.window, limit: decision.limit },
        'общий предел писем исчерпан: письма не отправляются до конца окна',
      );
    }
    return;
  }
  ctx.settings.mailer.send(letter).catch((error: unknown) => {
    request.log.error({ mail: mailErrorSummary(error) }, 'письмо не отправлено');
  });
}
