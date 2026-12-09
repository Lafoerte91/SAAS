import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql, TransactionRollbackError } from 'drizzle-orm';
import type { PgliteDatabase } from 'drizzle-orm/pglite';
import { emailTokenReadColumns, sessionReadColumns, userReadColumns } from '../src/db/index.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';
import {
  clientTablesKeyedById,
  findRlsProblems,
  restrictiveDeletePolicies,
  tablesWithoutAccountPolicy,
} from './helpers/rls-guard.ts';

// TASK-014: схема продукта, роли и права (Т-2, Т-5, Т-6, Т-7, Т-9, Т-10) и тест-страж RLS.

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const readRepoFile = (path: string) => readFileSync(`${repoRoot}${path}`, 'utf8');

type Transaction = Parameters<Parameters<PgliteDatabase['transaction']>[0]>[0];

// Проверка в транзакции, которая всегда откатывается: опытные таблицы и политики не остаются.
async function inRolledBackTransaction(
  db: PgliteDatabase,
  work: (tx: Transaction) => Promise<void>,
): Promise<void> {
  const outcome = await db
    .transaction(async (tx) => {
      await work(tx);
      tx.rollback();
    })
    .then(
      () => null,
      (rejected: unknown) => rejected,
    );
  expect(outcome).toBeInstanceOf(TransactionRollbackError);
}

// Права, которые есть у saas_app на таблицу.
const allTablePrivileges = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
] as const;

describe('схема продукта, роли и права', () => {
  let database: ProductTestDatabase;

  beforeAll(async () => {
    database = await createProductTestDatabase();
  });

  afterAll(async () => {
    await database.close();
  });

  async function rows<T extends Record<string, unknown>>(
    query: ReturnType<typeof sql>,
  ): Promise<T[]> {
    // Тип строк описывает сам тест: каталог PostgreSQL отдаёт строки известного вида.
    return (await database.db.execute<T>(query)).rows as T[];
  }

  async function tableNames(): Promise<string[]> {
    const result = await rows<{ name: string }>(sql`
      select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p') order by c.relname`);
    return result.map((row) => row.name);
  }

  describe('тест-страж RLS', () => {
    it('в схеме продукта каждая таблица клиента защищена', async () => {
      expect(await findRlsProblems(database.db)).toEqual([]);
    });

    it('схема продукта: ожидаемые таблицы, пробных таблиц TASK-012 нет', async () => {
      expect(await tableNames()).toEqual([
        'accounts',
        'bot_deletions',
        'bot_webhooks',
        'client_bots',
        'conversation_visits',
        'conversations',
        'email_tokens',
        'memberships',
        'messages',
        'platform_updates',
        'service_admins',
        'sessions',
        'site_bots',
        'site_keys',
        'sites',
        'user_accounts',
        'users',
        'visits',
        'widget_settings',
        'widget_stats_daily',
      ]);
    });

    it('исключения стража существуют в схеме и перечислены с причиной', async () => {
      const names = await tableNames();
      for (const [table, exception] of Object.entries(tablesWithoutAccountPolicy)) {
        expect(names).toContain(table);
        expect(exception.reason.length).toBeGreaterThan(20);
        expect(exception.columns.length).toBeGreaterThan(0);
      }
      for (const table of clientTablesKeyedById) {
        expect(names).toContain(table);
      }
    });

    it('ловит новую таблицу с account_id без защиты', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`create table guard_probe (id uuid primary key, account_id uuid)`);

        const problems = await findRlsProblems(tx);

        expect(problems).toEqual(
          expect.arrayContaining([
            expect.stringContaining('guard_probe: не включён ENABLE'),
            expect.stringContaining('guard_probe: не включён FORCE'),
            expect.stringContaining('guard_probe: политик 0'),
          ]),
        );
      });
    });

    it('ловит таблицу без FORCE', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`alter table memberships no force row level security`);

        expect(await findRlsProblems(tx)).toEqual([
          'memberships: не включён FORCE ROW LEVEL SECURITY',
        ]);
      });
    });

    it('ловит лишнюю разрешающую политику (USING true)', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(
          sql`create policy open_all on accounts for select to saas_app using (true)`,
        );

        expect(await findRlsProblems(tx)).toEqual(['accounts: политик 2, нужна ровно одна']);
      });
    });

    it('ловит политику, условие которой ослаблено добавкой OR true', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`drop policy accounts_account_isolation on accounts`);
        await tx.execute(sql`
          create policy accounts_account_isolation on accounts as permissive for all to saas_app
          using (id = nullif(current_setting('app.account_id', true), '')::uuid or true)
          with check (id = nullif(current_setting('app.account_id', true), '')::uuid or true)`);

        expect(await findRlsProblems(tx)).toEqual([
          'accounts: USING и WITH CHECK не одинаковое условие по app.account_id',
        ]);
      });
    });

    it('ловит ослабление только в WITH CHECK', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`drop policy memberships_account_isolation on memberships`);
        await tx.execute(sql`
          create policy memberships_account_isolation on memberships as permissive for all to saas_app
          using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
          with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid or true)`);

        expect(await findRlsProblems(tx)).toEqual([
          'memberships: USING и WITH CHECK не одинаковое условие по app.account_id',
        ]);
      });
    });

    it('исключение стража: новая колонка в user_accounts ловится', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`alter table user_accounts add column note text`);

        expect(await findRlsProblems(tx)).toEqual([
          'user_accounts: колонки account_id,note,user_id не совпадают со списком исключения account_id,user_id',
        ]);
      });
    });

    // service_admins без account_id, но в списке исключений: страж сверяет её колонки,
    // чтобы в таблицу прав администратора не добавили данные незаметно (Р-1, круг 2).
    it('исключение стража: новая колонка в service_admins ловится', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`alter table service_admins add column account_id uuid`);

        expect(await findRlsProblems(tx)).toEqual([
          'service_admins: колонки account_id,user_id не совпадают со списком исключения user_id',
        ]);
      });
    });

    it('таблица с именем свойства Object (constructor) не считается исключением', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`create table "constructor" (id uuid primary key, account_id uuid)`);

        expect(await findRlsProblems(tx)).toEqual(
          expect.arrayContaining([expect.stringContaining('constructor: не включён ENABLE')]),
        );
      });
    });

    it('ловит политику не для saas_app и с другим условием', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`drop policy memberships_account_isolation on memberships`);
        await tx.execute(
          sql`create policy wrong on memberships for all to public using (true) with check (true)`,
        );

        expect(await findRlsProblems(tx)).toEqual([
          'memberships: политика не FOR ALL TO saas_app',
          'memberships: USING и WITH CHECK не одинаковое условие по app.account_id',
        ]);
      });
    });

    // TASK-027: ограничивающие политики удаления для фоновой очистки.
    it('ограничивающие политики удаления записаны с причиной для таблиц со своим DELETE', () => {
      expect(Object.keys(restrictiveDeletePolicies).sort()).toEqual(['platform_updates', 'visits']);
      for (const policy of Object.values(restrictiveDeletePolicies)) {
        expect(policy.reason.length).toBeGreaterThan(20);
      }
    });

    it('ловит пропавшую ограничивающую политику удаления', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`drop policy visits_delete_expired_unlinked on visits`);

        expect(await findRlsProblems(tx)).toEqual([
          'visits: нет ограничивающей политики удаления в записанном виде',
        ]);
      });
    });

    it('ловит ослабленное условие ограничивающей политики удаления', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`drop policy platform_updates_delete_old on platform_updates`);
        await tx.execute(sql`
          create policy platform_updates_delete_old on platform_updates as restrictive
          for delete to saas_app using (received_at < now() - interval '30 days' or true)`);

        expect(await findRlsProblems(tx)).toEqual([
          'platform_updates: политик 2, нужна ровно одна',
          'platform_updates: нет ограничивающей политики удаления в записанном виде',
        ]);
      });
    });

    it('ловит разрешающую политику удаления под видом записанной (PERMISSIVE вместо RESTRICTIVE)', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`drop policy visits_delete_expired_unlinked on visits`);
        await tx.execute(sql`
          create policy visits_delete_expired_unlinked on visits as permissive
          for delete to saas_app using (true)`);

        expect(await findRlsProblems(tx)).toEqual([
          'visits: политик 2, нужна ровно одна',
          'visits: нет ограничивающей политики удаления в записанном виде',
        ]);
      });
    });

    it('ограничивающая политика на таблице не из списка считается лишней', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`
          create policy messages_delete_old on messages as restrictive
          for delete to saas_app using (created_at < now())`);

        expect(await findRlsProblems(tx)).toEqual(['messages: политик 2, нужна ровно одна']);
      });
    });
  });

  describe('ссылки и уникальные ключи таблиц клиента (Т-6, Т-7)', () => {
    type Executor = Pick<PgliteDatabase, 'execute'>;

    // Таблицы клиента: с колонкой account_id (кроме исключений стража) и accounts.
    async function clientTables(executor: Executor = database.db): Promise<string[]> {
      const result = await executor.execute<{ name: string }>(sql`
        select distinct c.relname as name from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        join pg_attribute a on a.attrelid = c.oid
        where n.nspname = 'public' and c.relkind in ('r', 'p') and a.attname = 'account_id'`);
      return [
        ...result.rows
          .map((row) => row.name)
          .filter((name) => !Object.hasOwn(tablesWithoutAccountPolicy, name)),
        ...clientTablesKeyedById,
      ];
    }

    type ForeignKeyRow = {
      name: string;
      from: string;
      to: string;
      fromColumns: string;
      toColumns: string;
    };

    // Внешние ключи между таблицами клиента. Колонки идут в порядке ключа (conkey, confkey):
    // i-я колонка ссылающейся таблицы ссылается на i-ю колонку целевой.
    async function clientForeignKeys(executor: Executor): Promise<ForeignKeyRow[]> {
      const client = await clientTables(executor);
      const keys = await executor.execute<ForeignKeyRow>(sql`
        select con.conname as name, src.relname as "from", dst.relname as "to",
          array_to_string(array(
            select a.attname from unnest(con.conkey) with ordinality as k(attnum, position)
            join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum
            order by k.position), ',') as "fromColumns",
          array_to_string(array(
            select a.attname from unnest(con.confkey) with ordinality as k(attnum, position)
            join pg_attribute a on a.attrelid = con.confrelid and a.attnum = k.attnum
            order by k.position), ',') as "toColumns"
        from pg_constraint con
        join pg_class src on src.oid = con.conrelid
        join pg_class dst on dst.oid = con.confrelid
        join pg_namespace n on n.oid = src.relnamespace
        where con.contype = 'f' and n.nspname = 'public'`);
      return keys.rows.filter((key) => client.includes(key.from) && client.includes(key.to));
    }

    // Ссылки, где account_id не ссылается на номер аккаунта целевой таблицы.
    // Сравниваются пары колонок по порядку: (account_id, user_id) → (user_id, account_id)
    // содержит account_id с обеих сторон, но связывает номер аккаунта с номером пользователя.
    async function foreignKeyProblems(executor: Executor): Promise<string[]> {
      const problems: string[] = [];
      for (const key of await clientForeignKeys(executor)) {
        const accountColumnOfTarget = clientTablesKeyedById.includes(key.to) ? 'id' : 'account_id';
        const from = key.fromColumns.split(',');
        const to = key.toColumns.split(',');
        const paired = from.some(
          (column, index) => column === 'account_id' && to[index] === accountColumnOfTarget,
        );
        if (!paired) {
          problems.push(
            `${key.name}: account_id не ссылается на ${key.to}.${accountColumnOfTarget}`,
          );
        }
      }
      return problems;
    }

    it('внешний ключ между таблицами клиента связывает account_id с номером аккаунта цели', async () => {
      const names = (await clientForeignKeys(database.db)).map((key) => key.name);

      // Сейчас такая ссылка одна: memberships → accounts. Проверка сработает и на будущих.
      expect(names).toContain('memberships_account_id_fk');
      expect(await foreignKeyProblems(database.db)).toEqual([]);
    });

    it('текущий аккаунт сессии ссылается на указатель, SET NULL только для current_account_id', async () => {
      const definitions = await rows<{ definition: string }>(sql`
        select pg_get_constraintdef(oid) as definition from pg_constraint
        where conname = 'sessions_current_account_fk'`);

      // Список колонок у SET NULL Drizzle не описывает, он дописан в миграцию 0002 руками.
      expect(definitions).toEqual([
        {
          definition:
            'FOREIGN KEY (user_id, current_account_id) REFERENCES user_accounts(user_id, account_id) ON DELETE SET NULL (current_account_id)',
        },
      ]);
    });

    it('строка /start ссылается на визит, SET NULL только для visit_id (TASK-025)', async () => {
      const definitions = await rows<{ definition: string }>(sql`
        select pg_get_constraintdef(oid) as definition from pg_constraint
        where conname = 'messages_visit_fk'`);

      expect(definitions).toEqual([
        {
          definition:
            'FOREIGN KEY (account_id, visit_id) REFERENCES visits(account_id, id) ON DELETE SET NULL (visit_id)',
        },
      ]);
    });

    // TASK-033: события бота и отметка удаления удаляются каскадом вместе с ботом.
    it('событие и отметка удаления ссылаются на бота с каскадом (TASK-033)', async () => {
      const definitions = await rows<{ name: string; definition: string }>(sql`
        select conname as name, pg_get_constraintdef(oid) as definition from pg_constraint
        where conname in ('platform_updates_client_bot_fk', 'bot_deletions_bot_fk',
                          'platform_updates_client_bot_check')
        order by conname`);

      expect(definitions).toEqual([
        {
          name: 'bot_deletions_bot_fk',
          definition:
            'FOREIGN KEY (account_id, client_bot_id) REFERENCES client_bots(account_id, id) ON DELETE CASCADE',
        },
        {
          name: 'platform_updates_client_bot_check',
          definition:
            "CHECK (((client_bot_id IS NULL) OR ((client_bot_id = bot_id) AND (source = ANY (ARRAY['telegram'::text, 'max'::text])))))",
        },
        {
          name: 'platform_updates_client_bot_fk',
          definition:
            'FOREIGN KEY (account_id, client_bot_id) REFERENCES client_bots(account_id, id) ON DELETE CASCADE',
        },
      ]);
    });

    // TASK-033: отметка удаления не переживает транзакцию: отложенный триггер на вставку.
    it('у отметки удаления бота отложенный триггер, функцию saas_app не исполняет', async () => {
      const triggers = await rows<{ name: string; deferrable: boolean; deferred: boolean }>(sql`
        select tgname as name, tgdeferrable as deferrable, tginitdeferred as deferred
        from pg_trigger where tgrelid = 'public.bot_deletions'::regclass and not tgisinternal`);
      const [execute] = await rows<{ has: boolean }>(sql`
        select has_function_privilege('saas_app',
          'public.bot_deletions_require_bot_deleted()', 'EXECUTE') as has`);

      expect(triggers).toEqual([
        { name: 'bot_deletions_bot_deleted', deferrable: true, deferred: true },
      ]);
      expect(execute?.has).toBe(false);
    });

    it('ловит составную ссылку, где account_id стоит в паре не с account_id', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`
          create table fk_probe (
            account_id uuid not null,
            user_id uuid not null,
            constraint fk_probe_membership_fk foreign key (account_id, user_id)
              references memberships (user_id, account_id)
          )`);

        expect(await foreignKeyProblems(tx)).toEqual([
          'fk_probe_membership_fk: account_id не ссылается на memberships.account_id',
        ]);
      });
    });

    it('уникальные ключи таблиц клиента включают account_id (кроме случайного id)', async () => {
      const client = await clientTables();
      const indexes = await rows<{ table: string; name: string; columns: string }>(sql`
        select t.relname as "table", i.relname as name,
          (select string_agg(attname, ',') from pg_attribute
             where attrelid = t.oid and attnum = any(ix.indkey)) as columns
        from pg_index ix
        join pg_class t on t.oid = ix.indrelid
        join pg_class i on i.oid = ix.indexrelid
        join pg_namespace n on n.oid = t.relnamespace
        where ix.indisunique and n.nspname = 'public'`);

      for (const index of indexes.filter((item) => client.includes(item.table))) {
        const columns = index.columns.split(',');
        const accountColumn = clientTablesKeyedById.includes(index.table) ? 'id' : 'account_id';
        // Первичный ключ из одного id допустим: значение случайное (gen_random_uuid), клиент его не выбирает.
        const isRandomId = columns.length === 1 && columns[0] === 'id';
        // Т-7: ключ сайта уникален во всём сервисе по смыслу (по нему скрипт находит сайт),
        // значение случайное (generateSiteKey, больше 128 бит) и клиентом не выбирается (TASK-021).
        const isRandomKey = index.table === 'sites' && index.columns === 'site_key';
        // TASK-024: бот мессенджера уникален во всём сервисе (один бот — один аккаунт): у бота
        // один вебхук, второе подключение в другом аккаунте перехватило бы его сообщения.
        // Номер бота клиент не выбирает: его отдаёт мессенджер по токену (getMe).
        const isMessengerBot =
          index.table === 'client_bots' &&
          [...columns].sort().join(',') === 'messenger_bot_id,platform';
        expect(
          isRandomId || isRandomKey || isMessengerBot || columns.includes(accountColumn),
          index.name,
        ).toBe(true);
      }
    });
  });

  describe('типы колонок (ТЗ, раздел 9)', () => {
    type ColumnRow = { table: string; column: string; type: string };

    async function columns(): Promise<ColumnRow[]> {
      return rows<ColumnRow>(sql`
        select table_name as "table", column_name as column, data_type as type
        from information_schema.columns where table_schema = 'public'`);
    }

    it('идентификаторы UUID', async () => {
      // Номер счётчика Метрики (TASK-021) не идентификатор строки, а номер во внешнем сервисе:
      // хранится строкой цифр, как его вводит клиент.
      // TASK-024: номера в мессенджере и в CRM тоже внешние (у Telegram число до 52 бит,
      // у MAX и CRM свой вид), хранятся строкой. update_id события: число источника (bigint).
      const externalIds = new Set([
        'sites.metrika_counter_id',
        'client_bots.messenger_bot_id',
        'conversations.messenger_user_id',
        'conversations.crm_chat_id',
        'platform_updates.update_id',
      ]);
      const ids = (await columns()).filter(
        (column) =>
          (column.column === 'id' || column.column.endsWith('_id')) &&
          !externalIds.has(`${column.table}.${column.column}`),
      );

      expect(ids.length).toBeGreaterThan(5);
      for (const column of ids) {
        expect(column.type, `${column.table}.${column.column}`).toBe('uuid');
      }
    });

    it('даты с часовым поясом', async () => {
      const dates = (await columns()).filter((column) => column.column.endsWith('_at'));

      expect(dates.length).toBeGreaterThan(5);
      for (const column of dates) {
        expect(column.type, `${column.table}.${column.column}`).toBe('timestamp with time zone');
      }
    });

    it('деньги в accounts целым числом копеек (bigint)', async () => {
      const money = (await columns()).filter((column) => column.column.endsWith('_kopecks'));

      expect(money.map((column) => column.column).sort()).toEqual([
        'balance_kopecks',
        'low_balance_threshold_kopecks',
      ]);
      for (const column of money) {
        expect(column.type).toBe('bigint');
      }
    });
  });

  describe('роли (Т-2, Т-9)', () => {
    type RoleRow = {
      name: string;
      superuser: boolean;
      bypassRls: boolean;
      inherit: boolean;
      login: boolean;
      createRole: boolean;
      createDb: boolean;
      hasPassword: boolean;
    };

    async function role(name: string): Promise<RoleRow | undefined> {
      const [row] = await rows<RoleRow>(sql`
        select rolname as name, rolsuper as superuser, rolbypassrls as "bypassRls",
               rolinherit as inherit, rolcanlogin as login, rolcreaterole as "createRole",
               rolcreatedb as "createDb", rolpassword is not null as "hasPassword"
        from pg_authid where rolname = ${name}`);
      return row;
    }

    it('saas_app: вход есть, без суперпользователя, BYPASSRLS, INHERIT, создания ролей и баз', async () => {
      expect(await role('saas_app')).toEqual({
        name: 'saas_app',
        superuser: false,
        bypassRls: false,
        inherit: false,
        login: true,
        createRole: false,
        createDb: false,
        // Пароль задаёт init-roles.sh из окружения, файл инициализации паролей не содержит.
        hasPassword: false,
      });
    });

    it('saas_owner: вход есть, не суперпользователь, без BYPASSRLS', async () => {
      expect(await role('saas_owner')).toMatchObject({
        superuser: false,
        bypassRls: false,
        login: true,
        createRole: false,
        createDb: false,
        hasPassword: false,
      });
    });

    it('saas_app не член никакой роли, в том числе saas_owner', async () => {
      const memberOf = await rows<{ name: string }>(sql`
        select r.rolname as name from pg_auth_members m
        join pg_roles r on r.oid = m.roleid
        join pg_roles u on u.oid = m.member
        where u.rolname = 'saas_app'`);

      expect(memberOf).toEqual([]);
    });
  });

  describe('владелец и права (Т-9, Т-10)', () => {
    it('владелец базы, схемы public и всех таблиц продукта: saas_owner', async () => {
      const [owners] = await rows<{ database: string; schema: string }>(sql`
        select (select pg_get_userbyid(datdba) from pg_database where datname = current_database()) as database,
               (select pg_get_userbyid(nspowner) from pg_namespace where nspname = 'public') as schema`);
      const tableOwners = await rows<{ owner: string }>(sql`
        select distinct pg_get_userbyid(c.relowner) as owner from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p', 'i', 'S', 'v')`);

      expect(owners).toEqual({ database: 'saas_owner', schema: 'saas_owner' });
      expect(tableOwners).toEqual([{ owner: 'saas_owner' }]);
    });

    it('saas_app: нет CREATE и TEMP на базу, нет CREATE на схему public, есть USAGE', async () => {
      const [privileges] = await rows<Record<string, boolean>>(sql`
        select has_database_privilege('saas_app', current_database(), 'CREATE') as "dbCreate",
               has_database_privilege('saas_app', current_database(), 'TEMP') as "dbTemp",
               has_database_privilege('saas_app', current_database(), 'CONNECT') as "dbConnect",
               has_schema_privilege('saas_app', 'public', 'CREATE') as "schemaCreate",
               has_schema_privilege('saas_app', 'public', 'USAGE') as "schemaUsage",
               has_schema_privilege('saas_app', 'drizzle', 'USAGE') as "migrationsUsage"`);

      expect(privileges).toEqual({
        dbCreate: false,
        dbTemp: false,
        dbConnect: true,
        schemaCreate: false,
        schemaUsage: true,
        migrationsUsage: false,
      });
    });

    it('saas_app: на каждой таблице только нужные права, без TRUNCATE, REFERENCES, TRIGGER', async () => {
      const granted: Record<string, string[]> = {};
      for (const table of await tableNames()) {
        granted[table] = [];
        for (const privilege of allTablePrivileges) {
          const [row] = await rows<{ has: boolean }>(
            sql`select has_table_privilege('saas_app', ${`public.${table}`}, ${privilege}) as has`,
          );
          if (row?.has === true) {
            granted[table].push(privilege);
          }
        }
      }

      expect(granted).toEqual({
        accounts: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
        memberships: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
        // Указатель удаляется только каскадом от memberships, DELETE не нужен (Н-4).
        user_accounts: ['SELECT', 'INSERT'],
        // Администраторов сервиса добавляет только владелец saas_owner (Р-1, круг 2).
        service_admins: ['SELECT'],
        // UPDATE на users, sessions, email_tokens выдан по колонкам, а не на таблицу:
        // см. тест ниже.
        users: ['SELECT', 'INSERT'],
        sessions: ['SELECT', 'INSERT', 'DELETE'],
        email_tokens: ['SELECT', 'INSERT', 'DELETE'],
        // TASK-021. UPDATE по колонкам: см. тесты ниже. Настройки удаляются только каскадом
        // вместе с сайтом, поэтому DELETE на widget_settings не выдан.
        sites: ['SELECT', 'INSERT', 'DELETE'],
        widget_settings: ['SELECT', 'INSERT'],
        // TASK-022. Указатель ключа удаляется только каскадом вместе с сайтом.
        // Счётчики меняются по колонкам (тест ниже).
        // TASK-027: DELETE на визиты только для очистки, что удалять, решает политика
        // visits_delete_expired_unlinked (страж RLS выше).
        site_keys: ['SELECT', 'INSERT'],
        visits: ['SELECT', 'INSERT', 'DELETE'],
        widget_stats_daily: ['SELECT', 'INSERT'],
        // TASK-024. UPDATE по колонкам: см. тесты ниже. Указатель вебхуков, чаты, визиты чатов
        // и сообщения удаляются только каскадом.
        client_bots: ['SELECT', 'INSERT', 'DELETE'],
        bot_webhooks: ['SELECT', 'INSERT'],
        site_bots: ['SELECT', 'INSERT', 'DELETE'],
        conversations: ['SELECT', 'INSERT'],
        conversation_visits: ['SELECT', 'INSERT'],
        messages: ['SELECT', 'INSERT'],
        // TASK-027: DELETE только для очистки, политика platform_updates_delete_old.
        // TASK-033: события бота удаляются вместе с ботом каскадом, нового права не нужно.
        platform_updates: ['SELECT', 'INSERT', 'DELETE'],
        // TASK-033: отметка удаления бота ставится и читается (политикой визитов),
        // исчезает только каскадом вместе с ботом.
        bot_deletions: ['SELECT', 'INSERT'],
      });
    });

    // Колонки таблицы, которые saas_app может менять (UPDATE), по алфавиту.
    async function updatableColumns(table: string): Promise<string[]> {
      const columnRows = await rows<{ name: string }>(sql`
        select column_name as name from information_schema.columns
        where table_schema = 'public' and table_name = ${table} order by column_name`);
      const updatable: string[] = [];
      for (const { name } of columnRows) {
        const [row] = await rows<{ has: boolean }>(
          sql`select has_column_privilege('saas_app', ${`public.${table}`}, ${name}, 'UPDATE') as has`,
        );
        if (row?.has === true) {
          updatable.push(name);
        }
      }
      return updatable;
    }

    // TASK-032: время согласия и редакция политики пишутся только при создании пользователя
    // (INSERT), менять их роли приложения нельзя.
    it('saas_app: UPDATE на users только по колонкам email, password_hash, email_verified_at', async () => {
      expect(await updatableColumns('users')).toEqual([
        'email',
        'email_verified_at',
        'password_hash',
      ]);
    });

    // Н-4: владелец сессии и хеш её идентификатора не меняются никогда (смена идентификатора
    // это новая строка), у ссылки из письма меняется только отметка об использовании.
    it('saas_app: UPDATE на sessions только current_account_id и expires_at', async () => {
      expect(await updatableColumns('sessions')).toEqual(['current_account_id', 'expires_at']);
    });

    it('saas_app: UPDATE на email_tokens только used_at', async () => {
      expect(await updatableColumns('email_tokens')).toEqual(['used_at']);
    });

    // TASK-021: ключ сайта, аккаунт и номер сайта не меняются никогда.
    // TASK-022: время сигнала скрипта last_seen_at, только эта колонка.
    it('saas_app: UPDATE на sites только domain, last_seen_at и metrika_counter_id', async () => {
      expect(await updatableColumns('sites')).toEqual([
        'domain',
        'last_seen_at',
        'metrika_counter_id',
      ]);
    });

    // TASK-022: счётчики дня меняются только прибавлением; сайт, аккаунт и дата строки нет.
    it('saas_app: UPDATE на widget_stats_daily только счётчики', async () => {
      expect(await updatableColumns('widget_stats_daily')).toEqual([
        'exit_shows',
        'loads',
        'opens',
        'timer_shows',
      ]);
    });

    it('saas_app: UPDATE на visits не выдан', async () => {
      expect(await updatableColumns('visits')).toEqual([]);
    });

    it('saas_app: UPDATE на widget_settings только settings и updated_at', async () => {
      expect(await updatableColumns('widget_settings')).toEqual(['settings', 'updated_at']);
    });

    it('saas_app: UPDATE по колонкам на остальных таблицах без политики не выдан', async () => {
      expect(await updatableColumns('user_accounts')).toEqual([]);
      expect(await updatableColumns('service_admins')).toEqual([]);
      expect(await updatableColumns('site_keys')).toEqual([]);
      expect(await updatableColumns('bot_webhooks')).toEqual([]);
      expect(await updatableColumns('bot_deletions')).toEqual([]);
    });

    // TASK-024: аккаунт, мессенджер и номер бота в мессенджере не меняются никогда.
    it('saas_app: UPDATE на client_bots только имя, токен, хеш секрета, статус, приветствие', async () => {
      expect(await updatableColumns('client_bots')).toEqual([
        'status',
        'token_encrypted',
        'username',
        'webhook_secret_hash',
        'welcome_text',
      ]);
    });

    // TASK-024: событие не меняется, только отметка разбора и код сбоя.
    it('saas_app: UPDATE на platform_updates только processed_at и error', async () => {
      expect(await updatableColumns('platform_updates')).toEqual(['error', 'processed_at']);
    });

    it('saas_app: UPDATE на привязки и визиты чатов не выдан', async () => {
      for (const table of ['site_bots', 'conversation_visits']) {
        expect(await updatableColumns(table), table).toEqual([]);
      }
    });

    // TASK-025: у чата меняются собеседник, время последнего сообщения и отметка просмотра;
    // бот, посетитель и аккаунт нет.
    it('saas_app: UPDATE на conversations только собеседник, время сообщения и просмотра', async () => {
      expect(await updatableColumns('conversations')).toEqual([
        'last_message_at',
        'last_read_at',
        'visitor_name',
        'visitor_username',
      ]);
    });

    // TASK-025: у сообщения меняются только статус доставки и код ошибки.
    it('saas_app: UPDATE на messages только status и error', async () => {
      expect(await updatableColumns('messages')).toEqual(['error', 'status']);
    });

    it('флага администратора в users нет: он в таблице service_admins (Р-1, круг 2)', async () => {
      const columnRows = await rows<{ name: string }>(sql`
        select column_name as name from information_schema.columns
        where table_schema = 'public' and table_name = 'users' order by column_name`);

      expect(columnRows.map((row) => row.name)).toEqual([
        'created_at',
        'email',
        'email_verified_at',
        'id',
        'password_hash',
        // TASK-032: согласие с политикой при регистрации.
        'privacy_consent_at',
        'privacy_policy_version',
      ]);
    });

    // TASK-032: у уже существующих пользователей поля согласия пустые, значения по умолчанию нет.
    it('поля согласия в users необязательные и без значения по умолчанию', async () => {
      const columnRows = await rows<{
        name: string;
        nullable: string;
        fallback: string | null;
      }>(sql`
        select column_name as name, is_nullable as nullable, column_default as fallback
        from information_schema.columns
        where table_schema = 'public' and table_name = 'users'
          and column_name in ('privacy_consent_at', 'privacy_policy_version')
        order by column_name`);

      expect(columnRows).toEqual([
        { name: 'privacy_consent_at', nullable: 'YES', fallback: null },
        { name: 'privacy_policy_version', nullable: 'YES', fallback: null },
      ]);
    });

    it('saas_app: INSERT в поля согласия users есть', async () => {
      for (const column of ['privacy_consent_at', 'privacy_policy_version']) {
        const [row] = await rows<{ has: boolean }>(
          sql`select has_column_privilege('saas_app', 'public.users', ${column}, 'INSERT') as has`,
        );
        expect(row?.has, column).toBe(true);
      }
    });

    it('функции в схеме public saas_app не исполняет по праву PUBLIC (права по умолчанию)', async () => {
      await inRolledBackTransaction(database.db, async (tx) => {
        await tx.execute(sql`set local role saas_owner`);
        await tx.execute(
          sql`create function public.guard_fn() returns int language sql as 'select 1'`,
        );
        const result = await tx.execute<{ has: boolean }>(
          sql`select has_function_privilege('saas_app', 'public.guard_fn()', 'EXECUTE') as has`,
        );

        expect(result.rows[0]?.has).toBe(false);
      });
    });
  });

  describe('чтение по умолчанию без хешей (Т-10)', () => {
    it('колонки чтения users, sessions, email_tokens не содержат хешей', () => {
      const names = [
        ...Object.values(userReadColumns),
        ...Object.values(sessionReadColumns),
        ...Object.values(emailTokenReadColumns),
      ].map((column) => column.name);

      expect(names.length).toBeGreaterThan(5);
      expect(names.filter((name) => /hash/i.test(name))).toEqual([]);
    });
  });

  describe('файл инициализации базы и docker-compose', () => {
    const rolesSql = readRepoFile('apps/api/db-init/roles.sql');
    const initScript = readRepoFile('apps/api/db-init/init-roles.sh');
    const compose = readRepoFile('docker-compose.yml');
    const envExample = readRepoFile('.env.example');

    it('паролей в файлах инициализации нет, пароли берутся из окружения', () => {
      expect(rolesSql).not.toMatch(/password\s+'/i);
      expect(initScript).not.toMatch(/password\s+'/i);
      expect(initScript).toContain('"$SAAS_OWNER_PASSWORD"');
      expect(initScript).toContain('"$SAAS_APP_PASSWORD"');
    });

    it('docker-compose подключает файл инициализации и передаёт пароли ролей из .env', () => {
      expect(compose).toContain('./apps/api/db-init/init-roles.sh:/docker-entrypoint-initdb.d/');
      expect(compose).toContain('./apps/api/db-init/roles.sql:/db-init/roles.sql:ro');
      expect(compose).toMatch(/SAAS_OWNER_PASSWORD: \$\{SAAS_OWNER_PASSWORD:\?/);
      expect(compose).toMatch(/SAAS_APP_PASSWORD: \$\{SAAS_APP_PASSWORD:\?/);
    });

    it('.env.example: DATABASE_URL и пароли ролей без значений', () => {
      for (const name of ['DATABASE_URL', 'SAAS_OWNER_PASSWORD', 'SAAS_APP_PASSWORD']) {
        // \r?: в рабочей копии Windows строки файла кончаются на \r\n.
        expect(envExample).toMatch(new RegExp(`^${name}=\\r?$`, 'm'));
      }
    });
  });
});
