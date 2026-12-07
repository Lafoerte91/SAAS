import type { FastifyInstance } from 'fastify';
import { saveWidgetSettingsRequestSchema } from '@saas/shared';
import { HttpError } from '../../http-error.ts';
import { withMember } from '../auth/with-member.ts';
import { siteIdFromParams } from '../sites/site-id.ts';
import { readWidgetSettings, saveWidgetSettings } from './settings.ts';

// Маршруты настроек виджета сайта (ТЗ 7.1–7.3, TASK-021). Внутри /api (src/api.ts).
// Читать и менять настройки может любой участник аккаунта (ТЗ 6.1: member, «настройки виджета»).
// Сайт другого аккаунта: 404, строку отсекают условие по аккаунту и RLS.

// Настройки: несколько текстов до 300 символов. 16 КБ с большим запасом.
const routeOptions = { bodyLimit: 16_384 };

const notFound = () => new HttpError(404, 'not_found');

export function registerWidgetRoutes(api: FastifyInstance): void {
  api.get('/sites/:siteId/widget-settings', async (request) => {
    const siteId = siteIdFromParams(request);
    const settings = await withMember(request, (tx, member) =>
      readWidgetSettings(tx, member.accountId, siteId),
    );
    if (settings === undefined) {
      throw notFound();
    }
    return { settings };
  });

  api.put('/sites/:siteId/widget-settings', routeOptions, async (request) => {
    const siteId = siteIdFromParams(request);
    const body = saveWidgetSettingsRequestSchema.parse(request.body);
    const settings = await withMember(request, (tx, member) =>
      saveWidgetSettings(tx, member.accountId, siteId, body.settings),
    );
    if (settings === undefined) {
      throw notFound();
    }
    return { settings };
  });
}
