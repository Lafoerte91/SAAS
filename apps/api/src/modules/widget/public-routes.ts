import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  createVisitRequestSchema,
  siteKeySchema,
  widgetEventRequestSchema,
  type WidgetPublicSettingsResponse,
} from '@saas/shared';
import { withAccount, withoutAccount, type Transaction } from '../../db/index.ts';
import { HttpError } from '../../http-error.ts';
import { readAccountTimezone } from '../accounts/accounts.ts';
import { RateLimiter, rateLimitKeyOfIp, type RateLimit } from '../auth/rate-limiter.ts';
import { activeMessengersOfSite } from '../bots/client-bots.ts';
import {
  findSiteByKey,
  markSiteSeen,
  readSiteForWidget,
  type SiteForWidget,
  type SiteOfKey,
} from '../sites/site-by-key.ts';
import { originAllowedForDomain, originHost } from './origin.ts';
import { readWidgetSettings } from './settings.ts';
import { addToWidgetCounter, type WidgetCounter } from './stats.ts';
import { createVisit } from './visits.ts';

// Публичные адреса скрипта виджета (ТЗ 6.2, 7.5, 7.10, 11; TASK-022). Регистрируются
// под /api/widget отдельно от адресов кабинета (src/api.ts): без cookie, без сессии и без
// проверки Origin кабинета.
//   GET  /api/widget/:siteKey/settings  настройки для скрипта
//   POST /api/widget/:siteKey/load      сигнал загрузки (время сигнала, счётчик загрузок)
//   POST /api/widget/:siteKey/events    событие: open, timer_show, exit_show
//   POST /api/widget/:siteKey/visits    визит при клике по мессенджеру, ответ: код визита
//
// Порядок проверок: предел по IP → вид ключа и Origin (без базы) → указатель ключа
// (один запрос) → предел по ключу (кроме настроек) → сайт и домен под аккаунтом сайта → работа.
//
// Почему настройки не считаются в предел сайта (TASK-027, Л-1 security TASK-022): ключ сайта
// публичен, и посторонний с многих IP мог бы выбрать общий предел сайта запросами настроек,
// тогда кнопка виджета не показалась бы настоящим посетителям. Настройки только читаются,
// от потока их защищает предел по IP. Пишущие адреса (load, events, visits) предел сайта
// по-прежнему ограничивает: каждый их запрос это запись в базу.
//
// CORS (решение TASK-022): ответ можно прочитать только странице с разрешённого Origin:
// Access-Control-Allow-Origin ровно присланный Origin (не *), Vary: Origin, без
// Allow-Credentials (cookie здесь не нужны). Предзапроса (OPTIONS) нет: скрипт шлёт простые
// запросы (тело JSON с типом text/plain, без своих заголовков), на OPTIONS сервер отвечает 404.
// Cache-Control: no-store у всех ответов, и у настроек тоже: изменения из кабинета
// видны на сайте сразу.

export type WidgetLimits = {
  // Все запросы виджета с одного IP (IPv6: подсеть /64).
  byIp: RateLimit;
  // Пишущие запросы к одному сайту (load, events, visits), с любых IP. Настройки не считаются.
  bySiteKey: RateLimit;
  // Визиты с одного IP: каждый визит это строка в базе, поэтому предел ниже.
  visitsByIp: RateLimit;
};

const MINUTE = 60_000;

// Пределы с запасом для живых посетителей. Один просмотр страницы это два запроса
// (настройки и загрузка); за одним IP бывает много людей (офис, мобильный оператор).
// 6000 в минуту на сайт: 100 запросов в секунду, больше, чем у сайтов наших клиентов.
export const defaultWidgetLimits: WidgetLimits = {
  byIp: { limit: 300, windowMs: MINUTE },
  bySiteKey: { limit: 6000, windowMs: MINUTE },
  visitsByIp: { limit: 20, windowMs: MINUTE },
};

// Тела маленькие: событие это одно слово, визит несколько адресов до 2048 символов
// (widgetApiLimits в packages/shared).
const smallBody = { bodyLimit: 4096 };
const visitBody = { bodyLimit: 10_240 };

const paramsSchema = z.object({ siteKey: z.string() });

const notFound = () => new HttpError(404, 'not_found');
const forbiddenOrigin = () => new HttpError(403, 'forbidden_origin');
const tooManyRequests = () => new HttpError(429, 'too_many_requests');

const counterOfEvent: Record<z.infer<typeof widgetEventRequestSchema>['type'], WidgetCounter> = {
  open: 'opens',
  timer_show: 'timerShows',
  exit_show: 'exitShows',
};

type Limiters = { [Name in keyof WidgetLimits]: RateLimiter };

type WidgetSite = SiteOfKey & SiteForWidget;

export function registerWidgetPublicRoutes(
  widget: FastifyInstance,
  limits: Partial<WidgetLimits> = {},
): void {
  // Своя копия счётчиков на каждое приложение, в памяти процесса (см. rate-limiter.ts).
  const settings = { ...defaultWidgetLimits, ...limits };
  const limiters: Limiters = {
    byIp: new RateLimiter(settings.byIp),
    bySiteKey: new RateLimiter(settings.bySiteKey),
    visitsByIp: new RateLimiter(settings.visitsByIp),
  };

  // Предел по IP до всего остального, в том числе до разбора тела и до базы.
  widget.addHook('onRequest', async (request) => {
    if (!limiters.byIp.take(rateLimitKeyOfIp(request.ip))) {
      throw tooManyRequests();
    }
  });
  widget.addHook('onSend', async (_request, reply, payload) => {
    reply.header('cache-control', 'no-store');
    // Ответ зависит от Origin: кеш не должен отдать ответ одного сайта другому.
    reply.header('vary', 'Origin');
    return payload;
  });

  widget.get('/:siteKey/settings', (request, reply) =>
    withWidgetSite(request, reply, undefined, (tx, site) => publicSettings(tx, site)),
  );

  widget.post('/:siteKey/load', smallBody, async (request, reply) => {
    await withWidgetSite(request, reply, limiters.bySiteKey, async (tx, site) => {
      await markSiteSeen(tx, site);
      await addToTodayCounter(tx, site, 'loads');
    });
    return reply.code(204).send();
  });

  widget.post('/:siteKey/events', smallBody, async (request, reply) => {
    const event = widgetEventRequestSchema.parse(jsonBody(request.body));
    await withWidgetSite(request, reply, limiters.bySiteKey, (tx, site) =>
      addToTodayCounter(tx, site, counterOfEvent[event.type]),
    );
    return reply.code(204).send();
  });

  widget.post('/:siteKey/visits', visitBody, async (request, reply) => {
    if (!limiters.visitsByIp.take(rateLimitKeyOfIp(request.ip))) {
      throw tooManyRequests();
    }
    const input = createVisitRequestSchema.parse(jsonBody(request.body));
    const code = await withWidgetSite(request, reply, limiters.bySiteKey, (tx, site) =>
      createVisit(tx, site.accountId, site.siteId, input),
    );
    return reply.code(201).send({ code });
  });
}

// Найти сайт по ключу, проверить Origin и выполнить работу под аккаунтом сайта.
// siteLimiter: предел сайта; undefined у чтения настроек (см. начало файла).
// Ответ с ошибкой (404, 403, 429) идёт без Access-Control-Allow-Origin: странице
// он не нужен, а чужой странице читать его незачем.
async function withWidgetSite<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  siteLimiter: RateLimiter | undefined,
  work: (tx: Transaction, site: WidgetSite) => Promise<T>,
): Promise<T> {
  const origin = request.headers.origin;
  const siteKey = siteKeySchema.safeParse(paramsSchema.parse(request.params).siteKey);
  if (originHost(origin) === undefined) {
    throw forbiddenOrigin();
  }
  if (!siteKey.success) {
    throw notFound();
  }
  // Шаг 1: указатель ключа без аккаунта. Неизвестный ключ: один запрос и 404.
  const found = await withoutAccount((tx) => findSiteByKey(tx, siteKey.data));
  if (found === undefined) {
    throw notFound();
  }
  // Ключ предела: номер сайта, а не ключ из адреса. Так в счётчики попадают только
  // существующие сайты, и случайные ключи не забивают память.
  if (siteLimiter !== undefined && !siteLimiter.take(found.siteId)) {
    throw tooManyRequests();
  }
  // Шаг 2: под аккаунтом сайта. Домен читается в той же транзакции, что и работа:
  // если Origin не подошёл, работа не выполняется и ничего не пишется.
  const result = await withAccount(found.accountId, async (tx) => {
    const details = await readSiteForWidget(tx, found);
    if (details === undefined) {
      throw notFound();
    }
    if (!originAllowedForDomain(origin, details.domain)) {
      throw forbiddenOrigin();
    }
    return work(tx, { ...found, ...details });
  });
  // origin здесь уже проверен originAllowedForDomain, это строка.
  reply.header('access-control-allow-origin', origin);
  return result;
}

async function publicSettings(
  tx: Transaction,
  site: WidgetSite,
): Promise<WidgetPublicSettingsResponse> {
  const settings = await readWidgetSettings(tx, site.accountId, site.siteId);
  if (settings === undefined) {
    throw notFound();
  }
  // Мессенджеры сайта: активные боты, привязанные к нему (TASK-024). Без бота список пустой.
  const messengers = await activeMessengersOfSite(tx, site.accountId, site.siteId);
  return { settings, metrikaCounterId: site.metrikaCounterId, messengers };
}

async function addToTodayCounter(
  tx: Transaction,
  site: WidgetSite,
  counter: WidgetCounter,
): Promise<void> {
  const timezone = await readAccountTimezone(tx, site.accountId);
  if (timezone === undefined) {
    throw new Error('аккаунт сайта не найден');
  }
  await addToWidgetCounter(tx, site, timezone, counter);
}

// Тело запроса как JSON. Скрипт шлёт JSON с типом text/plain (простой запрос CORS
// без предзапроса), такое тело Fastify отдаёт строкой. application/json Fastify
// разбирает сам. Неверный JSON: 400.
function jsonBody(body: unknown): unknown {
  if (typeof body !== 'string') {
    return body;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed;
  } catch {
    throw new HttpError(400, 'bad_request');
  }
}
