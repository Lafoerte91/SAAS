import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  createSiteRequestSchema,
  updateSiteRequestSchema,
  type SiteDetailResponse,
} from '@saas/shared';
import { DatabaseError } from '../../db/index.ts';
import { HttpError } from '../../http-error.ts';
import { RateLimiter } from '../auth/rate-limiter.ts';
import { withMember } from '../auth/with-member.ts';
import { siteIdFromParams } from './site-id.ts';
import { createSite, deleteSite, findSite, listSites, updateSite } from './sites.ts';

// Маршруты сайтов кабинета (ТЗ 6.2, TASK-021). Регистрируются внутри /api (src/api.ts):
// там проверка Origin у изменяющих запросов и Cache-Control: no-store.
// Номер аккаунта только из сессии (withMember), никогда из тела или адреса.
// Добавить, изменить, удалить сайт может только владелец: сайт входит в тарифы (ТЗ 6.3, В-5),
// а сотруднику (member) по ТЗ 6.1 доступны настройки виджета, но не сайты.

export type SitesSettings = {
  // Адрес кабинета (CABINET_URL): скрипт виджета отдаётся с того же адреса.
  url: string;
};

// Путь скрипта виджета (решение TASK-022). Под /api, как все адреса сервера (ТЗ 4.1):
// файл отдаёт сервер (modules/widget/script-route.ts, TASK-023), а не сборка кабинета.
// Менять только здесь.
export const WIDGET_SCRIPT_PATH = '/api/widget.js';

// Тела запросов сайтов маленькие (домен и номер счётчика).
const routeOptions = { bodyLimit: 4096 };

const MINUTE = 60_000;

const notFound = () => new HttpError(404, 'not_found');
const domainTaken = () => new HttpError(409, 'domain_taken');

export function registerSitesRoutes(api: FastifyInstance, settings: SitesSettings): void {
  // Частота создания сайтов: 20 в час на аккаунт (ТЗ 11). Счётчик в памяти процесса,
  // как у входа (см. rate-limiter.ts). Своя копия на каждое приложение.
  const createLimiter = new RateLimiter({ limit: 20, windowMs: 60 * MINUTE });
  const widgetScriptUrl = `${settings.url}${WIDGET_SCRIPT_PATH}`;

  api.get('/sites', (request) =>
    withMember(request, async (tx, member) => ({ sites: await listSites(tx, member.accountId) })),
  );

  api.post('/sites', routeOptions, (request, reply) => create(request, reply, createLimiter));

  api.get('/sites/:siteId', async (request): Promise<SiteDetailResponse> => {
    const siteId = siteIdFromParams(request);
    const site = await withMember(request, (tx, member) => findSite(tx, member.accountId, siteId));
    if (site === undefined) {
      throw notFound();
    }
    return { site, widgetScriptUrl };
  });

  api.put('/sites/:siteId', routeOptions, (request) => update(request));

  api.delete('/sites/:siteId', async (request, reply) => {
    const siteId = siteIdFromParams(request);
    const deleted = await withMember(
      request,
      (tx, member) => deleteSite(tx, member.accountId, siteId),
      { role: 'owner' },
    );
    if (!deleted) {
      throw notFound();
    }
    return reply.code(204).send();
  });
}

async function create(request: FastifyRequest, reply: FastifyReply, limiter: RateLimiter) {
  const body = createSiteRequestSchema.parse(request.body);
  const result = await withUniqueDomain(() =>
    withMember(
      request,
      (tx, member) => {
        // Внутри работы: ключ предела это аккаунт из сессии, и он известен только здесь.
        if (!limiter.take(member.accountId)) {
          throw new HttpError(429, 'too_many_requests');
        }
        return createSite(tx, member.accountId, body);
      },
      { role: 'owner' },
    ),
  );
  if (result === 'limit_reached') {
    throw new HttpError(409, 'site_limit_reached');
  }
  if (result === 'domain_taken') {
    throw domainTaken();
  }
  return reply.code(201).send({ site: result });
}

async function update(request: FastifyRequest) {
  const siteId = siteIdFromParams(request);
  const body = updateSiteRequestSchema.parse(request.body);
  const result = await withUniqueDomain(() =>
    withMember(request, (tx, member) => updateSite(tx, member.accountId, siteId, body), {
      role: 'owner',
    }),
  );
  if (result === undefined) {
    throw notFound();
  }
  if (result === 'domain_taken') {
    throw domainTaken();
  }
  return { site: result };
}

// Одновременная запись того же домена: проверку до записи прошли оба запроса, второй
// получил 23505 от ключа (account_id, domain). Ответ тот же, что у проверки: 409.
// Ключ включает account_id, поэтому по ответу не видно ничего о других аккаунтах (Т-7).
async function withUniqueDomain<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (
      error instanceof DatabaseError &&
      error.code === '23505' &&
      error.constraint === 'sites_account_domain_unique'
    ) {
      throw domainTaken();
    }
    throw error;
  }
}
