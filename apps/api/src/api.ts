import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError } from './http-error.ts';
import type { RateLimit } from './modules/auth/rate-limiter.ts';
import { registerAuthRoutes, type AuthSettings } from './modules/auth/routes.ts';
import { sessionRateLimitHook } from './modules/auth/session-rate-limit.ts';
import { registerBotRoutes } from './modules/bots/routes.ts';
import { WEBHOOK_PREFIX, type BotsRuntime } from './modules/bots/runtime.ts';
import { registerBotWebhookRoutes } from './modules/bots/webhook-routes.ts';
import { registerChatRoutes } from './modules/conversations/routes.ts';
import { registerSitesRoutes, WIDGET_SCRIPT_PATH } from './modules/sites/routes.ts';
import { registerWidgetPublicRoutes, type WidgetLimits } from './modules/widget/public-routes.ts';
import { registerWidgetRoutes } from './modules/widget/routes.ts';
import { registerWidgetScriptRoute } from './modules/widget/script-route.ts';

// Маршруты для кабинета под общим префиксом /api (ТЗ 4.1). /health остаётся без префикса.
// Здесь же защита, общая для всех маршрутов /api:
// - проверка заголовка Origin у изменяющих запросов (ТЗ 11, требование 16);
// - Cache-Control: no-store: ответы с данными пользователя не сохраняются в кэше браузера и прокси;
// - общий предел частоты запросов на сессию (TASK-027, auth/session-rate-limit.ts).
// CORS не включается: кабинет и API на одном адресе, чужим сайтам ответы читать не нужно.
//
// Исключение: публичные адреса скрипта виджета /api/widget/... (TASK-022). Они в отдельном
// плагине со своей защитой (modules/widget/public-routes.ts): Origin сверяется с доменом
// сайта, CORS только для него. Хуки плагина кабинета на них не действуют, и наоборот.
// Так же отдельно вебхуки мессенджеров /api/webhooks/... (TASK-024, bots/webhook-routes.ts).

export type ApiSettings = AuthSettings & {
  // Точный список значений Origin, с которых принимаются изменяющие запросы.
  origins: string[];
  // Общий предел запросов кабинета на сессию. Не задан: значение по умолчанию (задают тесты).
  cabinetLimit?: RateLimit;
  // Пределы частоты адресов виджета. Не заданы: значения по умолчанию (задают тесты).
  widgetLimits?: Partial<WidgetLimits>;
  // Файл собранного скрипта виджета. Не задан: apps/widget/dist/widget.js (задают тесты).
  widgetScriptFile?: string;
  // Боты клиента (TASK-024). Не заданы: боты выключены, список ботов работает,
  // подключение отвечает 503 bots_disabled, вебхуков нет.
  bots?: BotsRuntime;
};

// Методы, которые ничего не меняют. Остальные (POST, PUT, PATCH, DELETE и любые другие)
// проверяются.
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

// Изменяющий запрос без Origin или с чужим Origin: 403, ещё до разбора тела.
// Почему и для входа и регистрации: иначе чужой сайт мог бы войти от имени посетителя
// в аккаунт злоумышленника (подделка входа).
// Сравнение точное, строкой: никаких «заканчивается на», поддоменов и других портов.
function originGuard(origins: string[]) {
  const allowed = new Set(origins);
  return async (request: FastifyRequest) => {
    if (safeMethods.has(request.method)) {
      return;
    }
    const origin = request.headers.origin;
    if (origin === undefined || !allowed.has(origin)) {
      throw new HttpError(403, 'forbidden_origin');
    }
  };
}

export function registerApi(app: FastifyInstance, settings: ApiSettings): void {
  // Плагин без fastify-plugin: хуки ниже действуют только на маршруты внутри /api.
  app.register(
    async (api) => {
      api.addHook('onRequest', originGuard(settings.origins));
      api.addHook('onRequest', sessionRateLimitHook(settings.cabinetLimit));
      api.addHook('onSend', async (_request, reply, payload) => {
        reply.header('cache-control', 'no-store');
        return payload;
      });
      registerAuthRoutes(api, settings);
      registerSitesRoutes(api, settings);
      registerWidgetRoutes(api);
      registerBotRoutes(api, settings.bots);
      registerChatRoutes(api, settings.bots);
    },
    { prefix: '/api' },
  );
  app.register(
    async (widget) => {
      registerWidgetPublicRoutes(widget, settings.widgetLimits);
    },
    { prefix: '/api/widget' },
  );
  // Вебхуки мессенджеров (TASK-024): свой плагин, без cookie, Origin и CORS.
  const bots = settings.bots;
  if (bots !== undefined) {
    app.register(
      async (hooks) => {
        registerBotWebhookRoutes(hooks, bots);
      },
      { prefix: WEBHOOK_PREFIX },
    );
  }
  // Файл скрипта виджета (TASK-023): свой плагин, хуки кабинета (no-store, Origin)
  // на него не действуют.
  app.register(async (script) => {
    registerWidgetScriptRoute(script, WIDGET_SCRIPT_PATH, settings.widgetScriptFile);
  });
}
