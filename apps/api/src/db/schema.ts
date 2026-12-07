import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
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
    accountIsolation('visits_account_isolation', table.accountId),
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

export const emailTokenReadColumns = {
  id: emailTokens.id,
  userId: emailTokens.userId,
  kind: emailTokens.kind,
  expiresAt: emailTokens.expiresAt,
  usedAt: emailTokens.usedAt,
};
