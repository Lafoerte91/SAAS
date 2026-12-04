import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  pgPolicy,
  pgRole,
  pgTable,
  primaryKey,
  text,
  time,
  timestamp,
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
