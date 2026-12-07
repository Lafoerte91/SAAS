# Модуль widget

Настройки виджета, визиты, счётчики виджета (TZ.md, раздел 7).

- `settings.ts`: настройки виджета сайта (таблица `widget_settings`), проверка общей схемой `widgetSettingsSchema` из `packages/shared` при записи и чтении.
- `routes.ts`: `GET/PUT /api/sites/:siteId/widget-settings`, доступны любому участнику аккаунта.

Визиты и счётчики: следующие задачи.
