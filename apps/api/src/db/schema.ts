import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgPolicy,
  pgRole,
  pgTable,
  type AnyPgColumn,
  primaryKey,
  text,
  time,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// Схема базы продукта (ТЗ, раздел 9). Из этого файла drizzle-kit создаёт миграции:
//   из apps/api: npx drizzle-kit generate
// Права роли приложения (GRANT) и FORCE ROW LEVEL SECURITY drizzle-kit не создаёт,
// они в отдельной миграции 0001_grants_and_force.sql.
//
// Без импорта других файлов проекта: drizzle-kit читает этот файл своим загрузчиком.

// Роль, которой приложение входит в базу. Создаётся файлом инициализации (apps/api/db-init/),
// а не миграцией, поэтому existing(): drizzle-kit её не создаёт и не удаляет.
const appRole = pgRole('saas_app').existing();

// Номер аккаунта текущей транзакции. Его кладёт withAccount (src/db/access.ts)
// в настройку app.account_id на время транзакции.
// nullif: вне withAccount настройка пустая строка, а не NULL; пустая строка превращается в NULL,
// сравнение с NULL ложно, и политика не пропускает ни одной строки.
const currentAccountId = sql`nullif(current_setting('app.account_id', true), '')::uuid`;

// Дата со временем всегда с часовым поясом (ТЗ, раздел 9).
const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

// ---------- Таблицы с данными клиента: Row Level Security по аккаунту ----------

// Аккаунт: компания-клиент. Номер аккаунта это сам id, поэтому политика по id.
export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    timezone: text('timezone').notNull().default('Europe/Moscow'),
    // Время отчёта за сутки по часовому поясу аккаунта (ТЗ, раздел 8.5).
    reportTime: time('report_time').notNull().default('09:00'),
    // Деньги целым числом копеек (bigint). mode 'number': значения до 2^53 копеек
    // (около 90 трлн рублей) точны, а работать с обычным числом проще, чем с BigInt.
    balanceKopecks: bigint('balance_kopecks', { mode: 'number' }).notNull().default(0),
    lowBalanceThresholdKopecks: bigint('low_balance_threshold_kopecks', { mode: 'number' })
      .notNull()
      .default(0),
    blockedAt: timestamptz('blocked_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (table) => [
    pgPolicy('accounts_account_isolation', {
      as: 'permissive',
      for: 'all',
      to: appRole,
      using: sql`${table.id} = ${currentAccountId}`,
      withCheck: sql`${table.id} = ${currentAccountId}`,
    }),
  ],
);

// Политика «строки только текущего аккаунта» для таблицы с колонкой account_id.
const accountIsolation = (name: string, accountId: AnyPgColumn) =>
  pgPolicy(name, {
    as: 'permissive',
    for: 'all',
    to: appRole,
    using: sql`${accountId} = ${currentAccountId}`,
    withCheck: sql`${accountId} = ${currentAccountId}`,
  });

// Сайт клиента (ТЗ 6.2, TASK-021).
export const sites = pgTable(
  'sites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id').notNull(),
    // Имя хоста в нижнем регистре и punycode (схема siteDomainSchema в packages/shared).
    domain: text('domain').notNull(),
    // Ключ сайта для кода вставки. Уникален во всём сервисе: по нему скрипт находит сайт.
    // Случайный, 24 символа A-Z a-z 0-9 (больше 128 бит), клиент его не выбирает (Т-7).
    siteKey: text('site_key').notNull(),
    metrikaCounterId: text('metrika_counter_id'),
    // Последний сигнал скрипта с сайта (пишет TASK-022).
    lastSeenAt: timestamptz('last_seen_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'sites_account_id_fk',
      columns: [table.accountId],
      foreignColumns: [accounts.id],
    }).onDelete('cascade'),
    unique('sites_site_key_unique').on(table.siteKey),
    unique('sites_account_domain_unique').on(table.accountId, table.domain),
    // Цель для ссылки (account_id, site_id) из таблиц сайта: так ссылка проверяет и аккаунт (Т-6).
    unique('sites_account_id_id_unique').on(table.accountId, table.id),
    // Цель для ссылки из указателя site_keys (TASK-022): указатель совпадает с сайтом
    // и по ключу, а не только по аккаунту и номеру.
    unique('sites_account_id_id_site_key_unique').on(table.accountId, table.id, table.siteKey),
    check('sites_site_key_check', sql`${table.siteKey} ~ '^[A-Za-z0-9]{24}$'`),
    accountIsolation('sites_account_isolation', table.accountId),
  ],
);

// Настройки виджета сайта (ТЗ 7.1–7.3, TASK-021). Одна строка на сайт.
// Сами настройки одним столбцом jsonb: форму задаёт и проверяет общая схема Zod
// widgetSettingsSchema (packages/shared) при записи и при чтении.
export const widgetSettings = pgTable(
  'widget_settings',
  {
    siteId: uuid('site_id').notNull(),
    accountId: uuid('account_id').notNull(),
    settings: jsonb('settings').notNull(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (table) => [
    // Ключ (account_id, site_id): номер сайта уникален сам по себе, account_id в ключе
    // нужен по правилу Т-7. Одна строка на сайт всё равно: сайт принадлежит одному аккаунту.
    primaryKey({ name: 'widget_settings_pk', columns: [table.accountId, table.siteId] }),
    foreignKey({
      name: 'widget_settings_site_fk',
      columns: [table.accountId, table.siteId],
      foreignColumns: [sites.accountId, sites.id],
    }).onDelete('cascade'),
    check('widget_settings_settings_check', sql`jsonb_typeof(${table.settings}) = 'object'`),
    accountIsolation('widget_settings_account_isolation', table.accountId),
  ],
);

// Счётчики виджета по сайту и дню (ТЗ 7.10, TASK-022): загрузки, открытия окна выбора,
// показы окна по таймеру и окна при уходе. Скрипт сообщает о событии, сервер прибавляет единицу.
// date: день по часовому поясу аккаунта (решение TASK-022).
export const widgetStatsDaily = pgTable(
  'widget_stats_daily',
  {
    accountId: uuid('account_id').notNull(),
    siteId: uuid('site_id').notNull(),
    date: date('date', { mode: 'string' }).notNull(),
    loads: integer('loads').notNull().default(0),
    opens: integer('opens').notNull().default(0),
    timerShows: integer('timer_shows').notNull().default(0),
    exitShows: integer('exit_shows').notNull().default(0),
  },
  (table) => [
    // Уникальность (site_id, date) из ТЗ 9: ключ начинается с account_id по правилу Т-7,
    // одна строка на сайт и день всё равно, сайт принадлежит одному аккаунту.
    primaryKey({
      name: 'widget_stats_daily_pk',
      columns: [table.accountId, table.siteId, table.date],
    }),
    foreignKey({
      name: 'widget_stats_daily_site_fk',
      columns: [table.accountId, table.siteId],
      foreignColumns: [sites.accountId, sites.id],
    }).onDelete('cascade'),
    accountIsolation('widget_stats_daily_account_isolation', table.accountId),
  ],
);

// Визит: клик посетителя по мессенджеру в виджете (ТЗ 7.5, TASK-022). Код визита уходит
// в ссылку на бота, бот по нему связывает чат с визитом (TASK-024). Код живёт 7 дней.
export const visits = pgTable(
  'visits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id').notNull(),
    siteId: uuid('site_id').notNull(),
    // Мессенджер, по которому кликнул посетитель: клики по Telegram и MAX считаются
    // по визитам (ТЗ 7.10). В списке колонок ТЗ 9 его нет, добавлен этой задачей.
    platform: text('platform', { enum: ['telegram', 'max'] }).notNull(),
    // 16 символов A-Z a-z 0-9 (generateVisitCode).
    code: text('code').notNull(),
    clientIdYm: text('client_id_ym'),
    utmSource: text('utm_source'),
    utmMedium: text('utm_medium'),
    utmCampaign: text('utm_campaign'),
    utmContent: text('utm_content'),
    utmTerm: text('utm_term'),
    yclid: text('yclid'),
    referrer: text('referrer'),
    landingUrl: text('landing_url'),
    pageUrl: text('page_url').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    expiresAt: timestamptz('expires_at').notNull(),
  },
  (table) => [
    // Код уникален в аккаунте (Т-7). Почему не во всём сервисе: бот, получивший код,
    // принадлежит аккаунту, и визит ищется внутри этого аккаунта (withAccount).
    unique('visits_account_code_unique').on(table.accountId, table.code),
    foreignKey({
      name: 'visits_site_fk',
      columns: [table.accountId, table.siteId],
      foreignColumns: [sites.accountId, sites.id],
    }).onDelete('cascade'),
    check('visits_code_check', sql`${table.code} ~ '^[A-Za-z0-9]{16}$'`),
    check('visits_platform_check', sql`${table.platform} in ('telegram', 'max')`),
    // Цель для ссылки из conversation_visits (TASK-024): ссылка проверяет и аккаунт (Т-6).
    unique('visits_account_id_id_unique').on(table.accountId, table.id),
    accountIsolation('visits_account_isolation', table.accountId),
    // Удалять можно только истёкший визит, не привязанный к чату (фоновая очистка, TASK-027).
    // Ограничивающая (restrictive) политика складывается с политикой аккаунта через AND:
    // чужие строки по-прежнему не видны, а свои свежие и привязанные удалить нельзя даже
    // по ошибке в коде. Привязанный визит это источник чата, он хранится, пока есть чат.
    // Второе условие (TASK-033): визит чата бота, который удаляется в этой транзакции
    // (у бота есть отметка в bot_deletions). Отметка живёт только до удаления бота
    // в той же транзакции (см. botDeletions), поэтому очистка по расписанию этим путём
    // свежий визит не удалит. Имя политики прежнее: так drizzle-kit меняет только условие.
    pgPolicy('visits_delete_expired_unlinked', {
      as: 'restrictive',
      for: 'delete',
      to: appRole,
      using: sql`(${table.expiresAt} < now() and not exists (select 1 from "conversation_visits" where "conversation_visits"."account_id" = ${table.accountId} and "conversation_visits"."visit_id" = ${table.id})) or exists (select 1 from "conversation_visits" join "conversations" on "conversations"."account_id" = "conversation_visits"."account_id" and "conversations"."id" = "conversation_visits"."conversation_id" join "bot_deletions" on "bot_deletions"."account_id" = "conversations"."account_id" and "bot_deletions"."client_bot_id" = "conversations"."client_bot_id" where "conversation_visits"."account_id" = ${table.accountId} and "conversation_visits"."visit_id" = ${table.id})`,
    }),
  ],
);

// Бот клиента в мессенджере (ТЗ 7.6, TASK-024). Через него идут чаты виджета.
export const clientBots = pgTable(
  'client_bots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id').notNull(),
    platform: text('platform', { enum: ['telegram', 'max'] }).notNull(),
    // Номер бота в мессенджере (у Telegram поле id из getMe, до 52 бит): строкой,
    // чтобы одна колонка подошла и Telegram, и MAX.
    messengerBotId: text('messenger_bot_id').notNull(),
    // Имя бота только из ответа мессенджера (getMe), клиент его не вводит.
    username: text('username').notNull(),
    // Токен зашифрован AES-256-GCM (src/token-cipher.ts), в открытом виде не хранится.
    tokenEncrypted: text('token_encrypted').notNull(),
    // SHA-256 секрета вебхука (secret_token у setWebhook). Сам секрет не хранится.
    webhookSecretHash: text('webhook_secret_hash').notNull(),
    status: text('status', { enum: ['active', 'disconnected'] }).notNull(),
    // Приветствие после /start (ТЗ 7.6). Отправляется как текст, без разметки.
    welcomeText: text('welcome_text').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'client_bots_account_id_fk',
      columns: [table.accountId],
      foreignColumns: [accounts.id],
    }).onDelete('cascade'),
    // Один бот мессенджера во всём сервисе подключён к одному аккаунту. Почему без account_id
    // (исключение из Т-7, записано в стражe db-schema.test.ts): у бота один вебхук, и второе
    // подключение того же бота в другом аккаунте перехватило бы все его сообщения.
    // Значение клиент не выбирает: номер приходит от мессенджера по токену (getMe).
    unique('client_bots_platform_bot_unique').on(table.platform, table.messengerBotId),
    // Цели для ссылок из таблиц бота (Т-6): аккаунт, номер; аккаунт, номер, мессенджер.
    unique('client_bots_account_id_id_unique').on(table.accountId, table.id),
    unique('client_bots_account_id_id_platform_unique').on(
      table.accountId,
      table.id,
      table.platform,
    ),
    check('client_bots_platform_check', sql`${table.platform} in ('telegram', 'max')`),
    check('client_bots_status_check', sql`${table.status} in ('active', 'disconnected')`),
    check('client_bots_messenger_bot_id_check', sql`${table.messengerBotId} ~ '^[0-9]{1,20}$'`),
    check('client_bots_username_check', sql`${table.username} ~ '^[A-Za-z0-9_]{5,32}$'`),
    accountIsolation('client_bots_account_isolation', table.accountId),
  ],
);

// Привязка бота к сайту (ТЗ 7.6): один бот на несколько сайтов, у сайта один бот
// каждого мессенджера. platform в ключе: позже у сайта будет и бот Telegram, и бот MAX.
export const siteBots = pgTable(
  'site_bots',
  {
    accountId: uuid('account_id').notNull(),
    siteId: uuid('site_id').notNull(),
    platform: text('platform', { enum: ['telegram', 'max'] }).notNull(),
    clientBotId: uuid('client_bot_id').notNull(),
  },
  (table) => [
    primaryKey({ name: 'site_bots_pk', columns: [table.accountId, table.siteId, table.platform] }),
    foreignKey({
      name: 'site_bots_site_fk',
      columns: [table.accountId, table.siteId],
      foreignColumns: [sites.accountId, sites.id],
    }).onDelete('cascade'),
    // Ссылка и по мессенджеру: бот Telegram не встанет в строку MAX.
    foreignKey({
      name: 'site_bots_bot_fk',
      columns: [table.accountId, table.clientBotId, table.platform],
      foreignColumns: [clientBots.accountId, clientBots.id, clientBots.platform],
    }).onDelete('cascade'),
    check('site_bots_platform_check', sql`${table.platform} in ('telegram', 'max')`),
    accountIsolation('site_bots_account_isolation', table.accountId),
  ],
);

// Отметка «бот удаляется в этой транзакции» (TASK-033). Нужна, чтобы при удалении бота
// стереть свежие визиты его чатов: политика visits_delete_expired_unlinked пускает такой
// визит, только пока у его бота есть отметка. Отметка удаляется каскадом вместе с ботом.
// Остаться после фиксации она не может: триггер базы (миграция 0014_bot_deletions_grants.sql)
// откатывает транзакцию, где отметку поставили, а бота не удалили.
export const botDeletions = pgTable(
  'bot_deletions',
  {
    accountId: uuid('account_id').notNull(),
    clientBotId: uuid('client_bot_id').notNull(),
  },
  (table) => [
    primaryKey({ name: 'bot_deletions_pk', columns: [table.accountId, table.clientBotId] }),
    foreignKey({
      name: 'bot_deletions_bot_fk',
      columns: [table.accountId, table.clientBotId],
      foreignColumns: [clientBots.accountId, clientBots.id],
    }).onDelete('cascade'),
    accountIsolation('bot_deletions_account_isolation', table.accountId),
  ],
);

// Чат: переписка посетителя с ботом клиента (ТЗ 7.6, 9).
export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id').notNull(),
    clientBotId: uuid('client_bot_id').notNull(),
    platform: text('platform', { enum: ['telegram', 'max'] }).notNull(),
    // Номер личного чата посетителя с ботом в мессенджере (у Telegram chat.id), строкой.
    // На него бот отправляет ответы (sendMessage, chat_id).
    messengerUserId: text('messenger_user_id').notNull(),
    // CRM в первой версии нет (ТЗ 14.1): колонки по ТЗ 9, пока пустые.
    crmType: text('crm_type', { enum: ['bitrix24', 'amocrm'] }),
    crmChatId: text('crm_chat_id'),
    // Имя и ник собеседника из последнего сообщения (TASK-025), если мессенджер их прислал.
    // В ТЗ 9 этих колонок нет: ТЗ 7.6 требует показывать собеседника в списке чатов.
    visitorName: text('visitor_name'),
    visitorUsername: text('visitor_username'),
    // Время последнего сообщения: по нему сортируется список чатов (TASK-025).
    lastMessageAt: timestamptz('last_message_at').notNull().defaultNow(),
    // Когда чат последний раз открывали в кабинете: входящие позже это «непрочитанные».
    // Одна отметка на чат, а не на сотрудника (решение TASK-025).
    lastReadAt: timestamptz('last_read_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (table) => [
    // Список чатов аккаунта по времени последнего сообщения, страницами (TASK-025).
    index('conversations_last_message_idx').on(table.accountId, table.lastMessageAt, table.id),
    foreignKey({
      name: 'conversations_bot_fk',
      columns: [table.accountId, table.clientBotId],
      foreignColumns: [clientBots.accountId, clientBots.id],
    }).onDelete('cascade'),
    // Один чат на посетителя и бота.
    unique('conversations_bot_user_unique').on(
      table.accountId,
      table.clientBotId,
      table.messengerUserId,
    ),
    unique('conversations_account_id_id_unique').on(table.accountId, table.id),
    check('conversations_platform_check', sql`${table.platform} in ('telegram', 'max')`),
    check(
      'conversations_crm_type_check',
      sql`${table.crmType} is null or ${table.crmType} in ('bitrix24', 'amocrm')`,
    ),
    accountIsolation('conversations_account_isolation', table.accountId),
  ],
);

// Визиты чата (ТЗ 7.5): каждый приход по ссылке с кодом визита добавляет строку,
// история сохраняется. Чат без строк: «без источника».
export const conversationVisits = pgTable(
  'conversation_visits',
  {
    accountId: uuid('account_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    visitId: uuid('visit_id').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: 'conversation_visits_pk',
      columns: [table.accountId, table.conversationId, table.visitId],
    }),
    foreignKey({
      name: 'conversation_visits_conversation_fk',
      columns: [table.accountId, table.conversationId],
      foreignColumns: [conversations.accountId, conversations.id],
    }).onDelete('cascade'),
    // Удаление визита (вместе с сайтом) убирает и строку истории. Будущая очистка
    // истёкших визитов должна обходить визиты, привязанные к чатам (заметки TASK-024).
    foreignKey({
      name: 'conversation_visits_visit_fk',
      columns: [table.accountId, table.visitId],
      foreignColumns: [visits.accountId, visits.id],
    }).onDelete('cascade'),
    accountIsolation('conversation_visits_account_isolation', table.accountId),
  ],
);

// Сообщение чата (ТЗ 7.6, 9). Текст посетителя хранится как прислан и выводится как текст.
export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    direction: text('direction', { enum: ['in', 'out'] }).notNull(),
    // text, photo, document, voice; остальное other с текстом «[вложение: тип]».
    // start: посетитель начал чат командой /start (служебная строка истории, TASK-025).
    type: text('type', {
      enum: ['text', 'photo', 'document', 'voice', 'other', 'start'],
    }).notNull(),
    text: text('text'),
    // Ссылка на файл в мессенджере (у Telegram file_id). Файл не скачивается.
    fileRef: text('file_ref'),
    // Имя файла документа, если мессенджер его прислал (TASK-025: «[файл: имя]»).
    fileName: text('file_name'),
    // Статус доставки в CRM (ТЗ 9). В первой версии CRM нет: пусто.
    crmStatus: text('crm_status'),
    // Доставка исходящего посетителю (TASK-025): sending, sent, failed. У входящих пусто.
    status: text('status', { enum: ['sending', 'sent', 'failed'] }),
    // Постоянный код причины, если не доставлено (без текста мессенджера).
    error: text('error', { enum: ['blocked', 'bot_disconnected', 'rate_limited', 'failed'] }),
    // Ключ повтора ответа из кабинета: тот же ключ второй раз сообщение не создаёт.
    clientKey: text('client_key'),
    // У строки /start: визит, с которым пришёл посетитель.
    visitId: uuid('visit_id'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'messages_conversation_fk',
      columns: [table.accountId, table.conversationId],
      foreignColumns: [conversations.accountId, conversations.id],
    }).onDelete('cascade'),
    // Визит удалён вместе с сайтом: строка /start остаётся, ссылка обнуляется.
    // В базе ON DELETE SET NULL (visit_id): список колонок дописан в миграцию руками,
    // как у sessions_current_account_fk (иначе обнулился бы и account_id).
    foreignKey({
      name: 'messages_visit_fk',
      columns: [table.accountId, table.visitId],
      foreignColumns: [visits.accountId, visits.id],
    }).onDelete('set null'),
    unique('messages_client_key_unique').on(table.accountId, table.conversationId, table.clientKey),
    // История чата по времени (TASK-025).
    index('messages_conversation_created_idx').on(
      table.accountId,
      table.conversationId,
      table.createdAt,
    ),
    check('messages_direction_check', sql`${table.direction} in ('in', 'out')`),
    check(
      'messages_type_check',
      sql`${table.type} in ('text', 'photo', 'document', 'voice', 'other', 'start')`,
    ),
    check(
      'messages_status_check',
      sql`${table.status} is null or ${table.status} in ('sending', 'sent', 'failed')`,
    ),
    check(
      'messages_error_check',
      sql`${table.error} is null or ${table.error} in ('blocked', 'bot_disconnected', 'rate_limited', 'failed')`,
    ),
    check('messages_client_key_check', sql`${table.clientKey} ~ '^[A-Za-z0-9_-]{16,64}$'`),
    accountIsolation('messages_account_isolation', table.accountId),
  ],
);

// Сырые события мессенджеров и CRM (ТЗ 9, 10). Повтор события отсекается уникальностью,
// разбор идёт фоновой задачей. account_id: в событии переписка посетителя, это данные клиента.
export const platformUpdates = pgTable(
  'platform_updates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id').notNull(),
    source: text('source', { enum: ['telegram', 'max', 'bitrix24', 'amocrm'] }).notNull(),
    // Номер нашего подключения, от которого пришло событие (для Telegram: client_bots.id).
    botId: uuid('bot_id').notNull(),
    // Бот клиента, если событие пришло от него (TASK-033): тот же номер, что bot_id.
    // По этой ссылке событие удаляется каскадом сразу вместе с ботом. Почему не ссылка
    // от bot_id: по ТЗ 9 в таблицу пишут и CRM, и бот сервиса, у них bot_id не бот клиента.
    clientBotId: uuid('client_bot_id'),
    // Номер события у источника (у Telegram update_id).
    updateId: bigint('update_id', { mode: 'number' }).notNull(),
    payload: jsonb('payload').notNull(),
    receivedAt: timestamptz('received_at').notNull().defaultNow(),
    processedAt: timestamptz('processed_at'),
    // Постоянный код сбоя разбора (без текста чужих ошибок).
    error: text('error'),
  },
  (table) => [
    foreignKey({
      name: 'platform_updates_account_id_fk',
      columns: [table.accountId],
      foreignColumns: [accounts.id],
    }).onDelete('cascade'),
    // Удаление бота удаляет его события (TASK-033). Каскад база выполняет от владельца
    // таблиц, поэтому политика platform_updates_delete_old его не останавливает, а роли
    // приложения новое право не нужно: удалить свежее событие можно только вместе с ботом.
    foreignKey({
      name: 'platform_updates_client_bot_fk',
      columns: [table.accountId, table.clientBotId],
      foreignColumns: [clientBots.accountId, clientBots.id],
    }).onDelete('cascade'),
    // Для каскада: найти события бота без просмотра всей таблицы.
    index('platform_updates_client_bot_idx').on(table.accountId, table.clientBotId),
    check(
      'platform_updates_client_bot_check',
      sql`${table.clientBotId} is null or (${table.clientBotId} = ${table.botId} and ${table.source} in ('telegram', 'max'))`,
    ),
    // Уникальность (source, bot_id, update_id) из ТЗ 9. account_id впереди по правилу Т-7:
    // подключение принадлежит одному аккаунту, поэтому смысл ключа тот же.
    unique('platform_updates_update_unique').on(
      table.accountId,
      table.source,
      table.botId,
      table.updateId,
    ),
    check(
      'platform_updates_source_check',
      sql`${table.source} in ('telegram', 'max', 'bitrix24', 'amocrm')`,
    ),
    check('platform_updates_payload_check', sql`jsonb_typeof(${table.payload}) = 'object'`),
    accountIsolation('platform_updates_account_isolation', table.accountId),
    // Удалять можно только событие старше 30 дней (ТЗ 9; фоновая очистка, TASK-027).
    // Как у visits: ограничивающая политика, складывается с политикой аккаунта через AND.
    pgPolicy('platform_updates_delete_old', {
      as: 'restrictive',
      for: 'delete',
      to: appRole,
      using: sql`${table.receivedAt} < now() - interval '30 days'`,
    }),
  ],
);

// ---------- Таблицы без данных клиента: без политики по аккаунту ----------
// Защищены правами роли приложения и кодом (docs/security/TASK-012.md, Т-10).

// Пользователь: человек, который входит в кабинет. Не принадлежит одному аккаунту.
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    // Хеш argon2id. Сам пароль нигде не хранится (ТЗ, раздел 6.1).
    passwordHash: text('password_hash').notNull(),
    emailVerifiedAt: timestamptz('email_verified_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    // Согласие с политикой обработки данных при регистрации (TASK-032): когда и с какой
    // редакцией. Пишется только при создании пользователя регистрацией на сайте, менять
    // роли приложения нельзя (UPDATE по этим колонкам не выдан). Пусто: пользователь заведён
    // до TASK-032 или командой поддержки (create-user, add-member), согласие дано вне сервиса.
    privacyConsentAt: timestamptz('privacy_consent_at'),
    privacyPolicyVersion: text('privacy_policy_version'),
  },
  (table) => [
    // Почта уникальна без учёта регистра: Anna@x.ru и anna@x.ru это один человек.
    uniqueIndex('users_email_unique').on(sql`lower(${table.email})`),
  ],
);

// Администраторы сервиса (админка): строка есть, значит пользователь администратор.
// Заменяет колонку users.is_service_admin из раздела 9 ТЗ (решение главной сессии, TASK-014).
// Почему отдельная таблица, а не флаг в users: роль приложения создаёт пользователей (INSERT
// на users), и флаг в той же строке она могла бы выставить при вставке. На эту таблицу у роли
// приложения только SELECT (миграция 0001), строки добавляет и удаляет владелец saas_owner.
export const serviceAdmins = pgTable(
  'service_admins',
  {
    userId: uuid('user_id').primaryKey(),
  },
  (table) => [
    foreignKey({
      name: 'service_admins_user_id_fk',
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete('cascade'),
  ],
);

// Участие пользователя в аккаунте и его роль (ТЗ, раздел 6.1). Данные аккаунта: под RLS.
export const memberships = pgTable(
  'memberships',
  {
    accountId: uuid('account_id').notNull(),
    userId: uuid('user_id').notNull(),
    role: text('role', { enum: ['owner', 'member'] }).notNull(),
    receivesReport: boolean('receives_report').notNull().default(false),
  },
  (table) => [
    // Ключ начинается с account_id: уникальность внутри аккаунта (Т-7), индекс под политику.
    primaryKey({ name: 'memberships_pk', columns: [table.accountId, table.userId] }),
    foreignKey({
      name: 'memberships_account_id_fk',
      columns: [table.accountId],
      foreignColumns: [accounts.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'memberships_user_id_fk',
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete('cascade'),
    check('memberships_role_check', sql`${table.role} in ('owner', 'member')`),
    pgPolicy('memberships_account_isolation', {
      as: 'permissive',
      for: 'all',
      to: appRole,
      using: sql`${table.accountId} = ${currentAccountId}`,
      withCheck: sql`${table.accountId} = ${currentAccountId}`,
    }),
  ],
);

// Указатель «пользователь → аккаунт» (решение по Т-8, вариант «а»).
// Зачем: при входе аккаунт ещё не выбран, а memberships под RLS без аккаунта пуста.
// Здесь только два номера, данных клиента нет, поэтому политики по аккаунту нет.
// Список аккаунтов при входе: номера отсюда (withoutAccount), название и роль каждого
// читаются уже через withAccount(номер), то есть под политикой.
// Ссылка на memberships не даёт записать указатель туда, где пользователь не состоит,
// а при удалении членства указатель удаляется сам (cascade).
export const userAccounts = pgTable(
  'user_accounts',
  {
    userId: uuid('user_id').notNull(),
    accountId: uuid('account_id').notNull(),
  },
  (table) => [
    // Ключ начинается с user_id: поиск идёт по пользователю.
    primaryKey({ name: 'user_accounts_pk', columns: [table.userId, table.accountId] }),
    foreignKey({
      name: 'user_accounts_membership_fk',
      columns: [table.accountId, table.userId],
      foreignColumns: [memberships.accountId, memberships.userId],
    }).onDelete('cascade'),
  ],
);

// Указатель «ключ сайта → аккаунт и сайт» (TASK-022, по образцу user_accounts).
// Зачем: скрипт виджета приходит без сессии, по одному ключу сайта. sites под RLS,
// и без аккаунта (withoutAccount) в ней не видно ни одной строки. Здесь только ключ
// и два номера, данных клиента нет, поэтому политики по аккаунту нет.
// Найдя аккаунт здесь, публичные адреса работают дальше через withAccount(аккаунт сайта),
// то есть под политикой. Строку пишет создание сайта в той же транзакции.
// Ссылка на sites(account_id, id, site_key): указатель не может вести ключ к чужому сайту,
// а при удалении сайта удаляется сам (cascade).
export const siteKeys = pgTable(
  'site_keys',
  {
    siteKey: text('site_key').primaryKey(),
    accountId: uuid('account_id').notNull(),
    siteId: uuid('site_id').notNull(),
  },
  (table) => [
    foreignKey({
      name: 'site_keys_site_fk',
      columns: [table.accountId, table.siteId, table.siteKey],
      foreignColumns: [sites.accountId, sites.id, sites.siteKey],
    }).onDelete('cascade'),
  ],
);

// Указатель «бот → аккаунт» для вебхуков (TASK-024, по образцу site_keys).
// Зачем: Telegram присылает событие без сессии, на адрес с номером бота. client_bots под RLS,
// и без аккаунта (withoutAccount) в ней не видно ни одной строки. Здесь только два номера,
// данных клиента нет (ни токена, ни секрета), поэтому политики по аккаунту нет.
// Найдя аккаунт здесь, вебхук работает дальше через withAccount(аккаунт бота): секрет
// сверяется с хешем в client_bots уже под политикой. Строку пишет подключение бота
// в той же транзакции. Ссылка на client_bots(account_id, id): указатель не ведёт к чужому
// боту, а при удалении бота удаляется сам (cascade).
export const botWebhooks = pgTable(
  'bot_webhooks',
  {
    clientBotId: uuid('client_bot_id').primaryKey(),
    accountId: uuid('account_id').notNull(),
  },
  (table) => [
    foreignKey({
      name: 'bot_webhooks_bot_fk',
      columns: [table.accountId, table.clientBotId],
      foreignColumns: [clientBots.accountId, clientBots.id],
    }).onDelete('cascade'),
  ],
);

// Сессия входа (ТЗ, раздел 6.1). Хранится только хеш идентификатора из cookie.
export const sessions = pgTable(
  'sessions',
  {
    idHash: text('id_hash').primaryKey(),
    userId: uuid('user_id').notNull(),
    // Текущий аккаунт. Меняется только после проверки, что пользователь в нём состоит.
    currentAccountId: uuid('current_account_id'),
    expiresAt: timestamptz('expires_at').notNull(),
  },
  (table) => [
    foreignKey({
      name: 'sessions_user_id_fk',
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete('cascade'),
    // Текущий аккаунт ссылается на указатель (пользователь, аккаунт), а не на accounts:
    // в сессию нельзя записать аккаунт, где пользователь не состоит.
    // Членство или аккаунт удалены: сессия остаётся, обнуляется только текущий аккаунт.
    // В базе действие ON DELETE SET NULL (current_account_id), миграция 0000: без списка
    // колонок PostgreSQL обнулил бы и user_id (NOT NULL), и удаление членства упало бы.
    // Drizzle не умеет описать список колонок у SET NULL, поэтому здесь просто 'set null',
    // а список колонок дописан в SQL миграции руками. На снимок drizzle-kit это не влияет.
    foreignKey({
      name: 'sessions_current_account_fk',
      columns: [table.userId, table.currentAccountId],
      foreignColumns: [userAccounts.userId, userAccounts.accountId],
    }).onDelete('set null'),
  ],
);

// Одноразовые ссылки из писем: подтверждение почты, сброс пароля, приглашение (ТЗ, раздел 9).
// Хранится только хеш токена.
export const emailTokens = pgTable(
  'email_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    kind: text('kind', { enum: ['verify', 'reset', 'invite'] }).notNull(),
    tokenHash: text('token_hash').notNull().unique('email_tokens_token_hash_unique'),
    expiresAt: timestamptz('expires_at').notNull(),
    usedAt: timestamptz('used_at'),
  },
  (table) => [
    foreignKey({
      name: 'email_tokens_user_id_fk',
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete('cascade'),
    check('email_tokens_kind_check', sql`${table.kind} in ('verify', 'reset', 'invite')`),
  ],
);

// ---------- Колонки для чтения по умолчанию (Т-10) ----------
// Читать эти таблицы через select(колонки) отсюда, а не select() целиком:
// хеш пароля, сессии и токена в результат не попадает. Хеш читает только код входа
// и проверки ссылки, явно и по одному ключу.

export const userReadColumns = {
  id: users.id,
  email: users.email,
  emailVerifiedAt: users.emailVerifiedAt,
  createdAt: users.createdAt,
};

export const sessionReadColumns = {
  userId: sessions.userId,
  currentAccountId: sessions.currentAccountId,
  expiresAt: sessions.expiresAt,
};

// Бот клиента без токена и хеша секрета (TASK-024). Токен читает только код отправки
// и отключения, хеш только вебхук, явно и по одному боту.
export const clientBotReadColumns = {
  id: clientBots.id,
  accountId: clientBots.accountId,
  platform: clientBots.platform,
  messengerBotId: clientBots.messengerBotId,
  username: clientBots.username,
  status: clientBots.status,
  welcomeText: clientBots.welcomeText,
  createdAt: clientBots.createdAt,
};

export const emailTokenReadColumns = {
  id: emailTokens.id,
  userId: emailTokens.userId,
  kind: emailTokens.kind,
  expiresAt: emailTokens.expiresAt,
  usedAt: emailTokens.usedAt,
};
