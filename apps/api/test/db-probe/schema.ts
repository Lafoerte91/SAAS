import { sql } from 'drizzle-orm';
import {
  bigint,
  pgPolicy,
  pgRole,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

// ПРОБНАЯ СХЕМА TASK-012. Только для тестов, в схему продукта не входит.
// Здесь проверяется, что Drizzle, Row Level Security и ON CONFLICT работают на PGlite.
// Настоящие таблицы продукта (ТЗ, раздел 9) появятся в своих задачах в apps/api/src.

// Роль, под которой работает приложение: не суперпользователь и не владелец таблиц.
// existing(): роль создаёт своя миграция (0000_probe_roles.sql), drizzle-kit её не трогает.
// Почему так: на боевом сервере роли создаёт администратор базы один раз, а не каждая миграция.
export const probeAppRole = pgRole('probe_app_user').existing();

// Номер аккаунта текущего запроса. Приложение кладёт его в настройку сеанса
// set_config('app.account_id', ..., true) в начале каждой транзакции.
// nullif: после конца транзакции PostgreSQL оставляет пустую строку, а не NULL;
// пустая строка превращается в NULL, и политика не пропускает ни одной строки.
const currentAccountId = sql`nullif(current_setting('app.account_id', true), '')::uuid`;

// Таблица с данными клиента: на ней проверяется изоляция аккаунтов.
export const probeNotes = pgTable(
  'probe_notes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id').notNull(),
    text: text('text').notNull(),
  },
  (table) => [
    // pgPolicy сам включает Row Level Security на таблице.
    pgPolicy('probe_notes_account_isolation', {
      as: 'permissive',
      for: 'all',
      to: probeAppRole,
      using: sql`${table.accountId} = ${currentAccountId}`,
      withCheck: sql`${table.accountId} = ${currentAccountId}`,
    }),
  ],
);

// Копия устройства platform_updates (ТЗ, раздел 9): уникальность (source, bot_id, update_id)
// отсекает повторное событие (ТЗ, раздел 10).
export const probePlatformUpdates = pgTable(
  'probe_platform_updates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    source: text('source').notNull(),
    botId: text('bot_id').notNull(),
    // bigint с запасом: документация Telegram не ограничивает размер update_id.
    updateId: bigint('update_id', { mode: 'number' }).notNull(),
    payload: text('payload').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('probe_platform_updates_source_bot_update').on(
      table.source,
      table.botId,
      table.updateId,
    ),
  ],
);
