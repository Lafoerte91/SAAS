import { sql } from 'drizzle-orm';
import type { PgliteDatabase } from 'drizzle-orm/pglite';

// База или транзакция PGlite: стражу нужен только execute.
type Executor = Pick<PgliteDatabase, 'execute'>;

// Тест-страж Row Level Security (TASK-014, Т-5). Смотрит в каталог базы (pg_class, pg_policies),
// а не в код: так ловится и таблица, которую добавили миграцией и забыли защитить.

// Таблицы с данными клиента, у которых номер аккаунта лежит не в колонке account_id.
// У accounts номер аккаунта это сам id строки.
export const clientTablesKeyedById: readonly string[] = ['accounts'];

// Таблица без политики по аккаунту: причина и точный список колонок.
// Почему список колонок: без него исключение выключало бы проверку таблицы целиком,
// и в неё можно было бы незаметно добавить данные клиента (reviewer TASK-014, круг 1).
type GuardException = { reason: string; columns: readonly string[] };

// Таблицы, на которых политики по аккаунту нет намеренно, и страж сверяет их колонки.
// Каждая с причиной и колонками по алфавиту. Добавлять сюда только по решению главной сессии.
// Колонки сверяются у каждой таблицы списка, есть в ней account_id или нет.
export const tablesWithoutAccountPolicy: Readonly<Record<string, GuardException>> = {
  user_accounts: {
    reason:
      'указатель «пользователь → аккаунт» без данных клиента (решение по Т-8, вариант «а»): ' +
      'по нему при входе ищутся аккаунты пользователя, когда аккаунт ещё не выбран',
    columns: ['account_id', 'user_id'],
  },
  // Почему в списке, хотя account_id нет: таблица решает, кто администратор сервиса.
  // Любая новая колонка (в том числе account_id) должна пройти через решение главной сессии.
  service_admins: {
    reason:
      'список администраторов сервиса (Р-1, TASK-014): права на весь сервис, а не на аккаунт; ' +
      'роль приложения только читает, строки добавляет владелец saas_owner',
    columns: ['user_id'],
  },
  // TASK-022. Почему без политики: скрипт виджета приходит без сессии, и аккаунт сайта ещё
  // не известен. sites под RLS без аккаунта пуста, поэтому сайт ищется здесь (withoutAccount),
  // а дальше вся работа идёт через withAccount(аккаунт сайта), то есть под политикой.
  site_keys: {
    reason:
      'указатель «ключ сайта → аккаунт и сайт» без данных клиента (TASK-022, как user_accounts): ' +
      'по нему публичные адреса виджета находят сайт, когда сессии и аккаунта нет',
    columns: ['account_id', 'site_id', 'site_key'],
  },
  // TASK-024. Почему без политики: Telegram присылает событие без сессии, на адрес с номером
  // бота. client_bots под RLS без аккаунта пуста, поэтому аккаунт бота ищется здесь
  // (withoutAccount), а секрет сверяется и событие пишется через withAccount(аккаунт бота).
  bot_webhooks: {
    reason:
      'указатель «бот → аккаунт» без данных клиента (TASK-024, как site_keys): ' +
      'по нему вебхук мессенджера находит аккаунт бота, когда сессии и аккаунта нет',
    columns: ['account_id', 'client_bot_id'],
  },
};

// Ограничивающие политики удаления (TASK-027): у таблицы есть право DELETE для фоновой
// очистки, а политика оставляет удалению только устаревшие строки. Ограничивающая политика
// складывается с политикой аккаунта через AND, то есть доступ только сужает. Страж требует,
// чтобы такая политика была ровно этой (имя, условие слово в слово, DELETE, saas_app):
// пропала или ослаблена — право DELETE открыло бы удаление свежих строк.
// Условие взято из pg_policies базы продукта (PGlite), не набрано по памяти.
type RestrictiveDeletePolicy = { name: string; using: string; reason: string };

export const restrictiveDeletePolicies: Readonly<Record<string, RestrictiveDeletePolicy>> = {
  visits: {
    name: 'visits_delete_expired_unlinked',
    using:
      '(((expires_at < now()) AND (NOT (EXISTS ( SELECT 1\n   FROM conversation_visits\n' +
      '  WHERE ((conversation_visits.account_id = visits.account_id) AND ' +
      '(conversation_visits.visit_id = visits.id)))))) OR (EXISTS ( SELECT 1\n' +
      '   FROM ((conversation_visits\n' +
      '     JOIN conversations ON (((conversations.account_id = conversation_visits.account_id) AND ' +
      '(conversations.id = conversation_visits.conversation_id))))\n' +
      '     JOIN bot_deletions ON (((bot_deletions.account_id = conversations.account_id) AND ' +
      '(bot_deletions.client_bot_id = conversations.client_bot_id))))\n' +
      '  WHERE ((conversation_visits.account_id = visits.account_id) AND ' +
      '(conversation_visits.visit_id = visits.id)))))',
    reason:
      'очистка: только истёкший визит, не привязанный к чату; удаление бота (TASK-033): ' +
      'визит чата бота с отметкой удаления, отметка живёт только в транзакции удаления бота',
  },
  platform_updates: {
    name: 'platform_updates_delete_old',
    using: "(received_at < (now() - '30 days'::interval))",
    reason: 'очистка: только сырое событие старше 30 дней (ТЗ 9)',
  },
};

// Политика совпадает с записанной ограничивающей политикой удаления этой таблицы.
function isListedRestrictivePolicy(table: string, policy: PolicyRow): boolean {
  const listed = Object.hasOwn(restrictiveDeletePolicies, table)
    ? restrictiveDeletePolicies[table]
    : undefined;
  const roles = rolesOf(policy);
  return (
    listed !== undefined &&
    policy.name === listed.name &&
    policy.permissive === 'RESTRICTIVE' &&
    policy.command === 'DELETE' &&
    roles.length === 1 &&
    roles[0] === 'saas_app' &&
    policy.using === listed.using &&
    policy.check === null
  );
}

// Записанная ограничивающая политика есть в базе ровно в своём виде.
function problemsOfRestrictivePolicies(table: string, policies: PolicyRow[]): string[] {
  if (!Object.hasOwn(restrictiveDeletePolicies, table)) {
    return [];
  }
  const found = policies.some((policy) => isListedRestrictivePolicy(table, policy));
  return found ? [] : [`${table}: нет ограничивающей политики удаления в записанном виде`];
}

// Точное условие политики в том виде, как его отдаёт pg_policies (qual и with_check).
// Текст взят из pg_policies базы продукта (PGlite, PostgreSQL 18.7), не набран по памяти.
// Почему сравнение на равенство, а не «содержит»: условие «... OR true» содержит нужный текст,
// но пропускает все строки.
function expectedPolicyCondition(accountColumn: string): string {
  return `(${accountColumn} = (NULLIF(current_setting('app.account_id'::text, true), ''::text))::uuid)`;
}

type TableRow = {
  name: string;
  rls: boolean;
  force: boolean;
  hasAccountId: boolean;
};

type PolicyRow = {
  table: string;
  name: string;
  permissive: string;
  roles: string[] | string;
  command: string;
  using: string | null;
  check: string | null;
};

// Обычные таблицы схемы public. Схема drizzle (журнал миграций) сюда не входит.
async function productTables(db: Executor): Promise<TableRow[]> {
  const result = await db.execute<TableRow>(sql`
    select c.relname as name,
           c.relrowsecurity as rls,
           c.relforcerowsecurity as force,
           exists (
             select 1 from pg_attribute a
             where a.attrelid = c.oid and a.attname = 'account_id' and not a.attisdropped
           ) as "hasAccountId"
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p')
    order by c.relname`);
  return result.rows;
}

async function productPolicies(db: Executor): Promise<PolicyRow[]> {
  const result = await db.execute<PolicyRow>(sql`
    select tablename as "table", policyname as name, permissive, roles, cmd as command,
           qual as using, with_check as check
    from pg_policies
    where schemaname = 'public'`);
  return result.rows;
}

// В PGlite массив name[] может прийти строкой вида {saas_app}: приводим к массиву.
function rolesOf(policy: PolicyRow): string[] {
  if (Array.isArray(policy.roles)) {
    return policy.roles;
  }
  return policy.roles.replace(/^\{|\}$/g, '').split(',');
}

// Что не так с защитой одной таблицы клиента. Пустой список: защищена.
function problemsOfClientTable(table: TableRow, policies: PolicyRow[]): string[] {
  const problems: string[] = [];
  if (!table.rls) {
    problems.push(`${table.name}: не включён ENABLE ROW LEVEL SECURITY`);
  }
  if (!table.force) {
    problems.push(`${table.name}: не включён FORCE ROW LEVEL SECURITY`);
  }
  // Разрешающие политики складываются через OR: лишняя политика с USING (true) открыла бы всё.
  // Поэтому политика ровно одна.
  if (policies.length !== 1) {
    problems.push(`${table.name}: политик ${policies.length}, нужна ровно одна`);
    return problems;
  }
  const [policy] = policies;
  if (policy === undefined) {
    return problems;
  }
  const roles = rolesOf(policy);
  if (policy.command !== 'ALL' || roles.length !== 1 || roles[0] !== 'saas_app') {
    problems.push(`${table.name}: политика не FOR ALL TO saas_app`);
  }
  if (policy.permissive !== 'PERMISSIVE') {
    problems.push(`${table.name}: политика не PERMISSIVE`);
  }
  const accountColumn = clientTablesKeyedById.includes(table.name) ? 'id' : 'account_id';
  const expected = expectedPolicyCondition(accountColumn);
  if (policy.using !== expected || policy.check !== expected) {
    problems.push(`${table.name}: USING и WITH CHECK не одинаковое условие по app.account_id`);
  }
  return problems;
}

// Колонки таблицы схемы public по алфавиту.
async function columnsOf(db: Executor, table: string): Promise<string[]> {
  const result = await db.execute<{ name: string }>(sql`
    select column_name as name from information_schema.columns
    where table_schema = 'public' and table_name = ${table}
    order by column_name`);
  return result.rows.map((row) => row.name);
}

// Исключение действует, только пока колонки таблицы совпадают с записанными в нём.
async function problemsOfException(
  db: Executor,
  table: string,
  exception: GuardException,
): Promise<string[]> {
  const actual = (await columnsOf(db, table)).join(',');
  const expected = [...exception.columns].sort().join(',');
  if (actual === expected) {
    return [];
  }
  return [`${table}: колонки ${actual} не совпадают со списком исключения ${expected}`];
}

// Все нарушения в базе. Пустой список: каждая таблица клиента защищена.
export async function findRlsProblems(db: Executor): Promise<string[]> {
  const tables = await productTables(db);
  const policies = await productPolicies(db);
  const problems: string[] = [];
  for (const table of tables) {
    // Object.hasOwn, а не in: in видит и свойства Object (constructor, toString),
    // и таблица с таким именем молча считалась бы исключением.
    const exception = Object.hasOwn(tablesWithoutAccountPolicy, table.name)
      ? tablesWithoutAccountPolicy[table.name]
      : undefined;
    if (exception !== undefined) {
      problems.push(...(await problemsOfException(db, table.name, exception)));
      continue;
    }
    const isClientTable = table.hasAccountId || clientTablesKeyedById.includes(table.name);
    if (!isClientTable) {
      continue;
    }
    const own = policies.filter((policy) => policy.table === table.name);
    // Записанные ограничивающие политики удаления только сужают доступ, поэтому в счёт
    // «ровно одна политика» не входят. Любая другая лишняя политика по-прежнему ловится.
    const rest = own.filter((policy) => !isListedRestrictivePolicy(table.name, policy));
    problems.push(...problemsOfClientTable(table, rest));
    problems.push(...problemsOfRestrictivePolicies(table.name, own));
  }
  return problems;
}
