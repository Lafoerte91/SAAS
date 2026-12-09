# Модуль widget

Настройки виджета, визиты, счётчики виджета (TZ.md, раздел 7).

- `settings.ts`: настройки виджета сайта (таблица `widget_settings`), проверка общей схемой `widgetSettingsSchema` из `packages/shared` при записи и чтении.
- `routes.ts`: `GET/PUT /api/sites/:siteId/widget-settings`, доступны любому участнику аккаунта.

- `public-routes.ts`: публичные адреса скрипта виджета `/api/widget/:siteKey/{settings,load,events,visits}` (TASK-022). Без сессии: сайт по ключу, Origin только с домена сайта и поддоменов (https), CORS только для них, предел частоты по IP и по сайту (настройки пределом сайта не считаются, TASK-027).
- `origin.ts`: проверка заголовка Origin.
- `stats.ts`: счётчики по сайту и дню (таблица `widget_stats_daily`), день по часовому поясу аккаунта.
- `visits.ts`: визиты (таблица `visits`) и код визита; очистка истёкших визитов без чата (TASK-027); удаление визитов чатов удаляемого бота (TASK-033).
