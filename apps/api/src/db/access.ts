import { AsyncLocalStorage } from 'node:async_hooks';
import { DrizzleQueryError, sql, type ExtractTablesWithRelations, type SQL } from 'drizzle-orm';
import type { PgQueryResultHKT, PgTransaction } from 'drizzle-orm/pg-core';
import { z } from 'zod';

// Единственный путь к данным (TASK-014, требования Т-3 и Т-4 из docs/security/TASK-012.md).
// Модули получают транзакцию только через withAccount или withoutAccount, сам пул соединений
// и драйвер им не видны (правило ESLint в eslint.config.js).

// Транзакция, которую получает работа. Общий тип Drizzle для PostgreSQL: работе всё равно,
// какой драйвер под ним (pg на сервере, PGlite в тестах).
export type Transaction = PgTransaction<
  PgQueryResultHKT,
  Record<string, never>,
  ExtractTablesWithRelations<Record<string, never>>
>;

// Открыть транзакцию и выполнить в ней работу. Подставляется при подключении:
// на сервере connectServerDatabase (connection.ts), в тестах помощник базы.
export type TransactionRunner = <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;

// Номер аккаунта не UUID. Значение в текст не подставляется: оно могло прийти извне.
export class InvalidAccountIdError extends Error {
  override name = 'InvalidAccountIdError';
  constructor() {
    super('номер аккаунта не UUID');
  }
}

// База не подключена: DATABASE_URL не задан или подключение уже закрыто.
export class DatabaseNotConnectedError extends Error {
  override name = 'DatabaseNotConnectedError';
  constructor() {
    super('база не подключена');
  }
}

// Объект tx использован после конца транзакции (Н-1, docs/security/TASK-014.md).
// Почему отдельная проверка: на пуле pg соединение после транзакции возвращается в пул,
// и запрос через сохранённый tx ушёл бы на него, возможно внутрь чужой транзакции
// другого аккаунта. PGlite такое ловит сам, pg нет.
export class TransactionClosedError extends Error {
  override name = 'TransactionClosedError';
  constructor() {
    super(
      'транзакция уже закончилась: объект tx нельзя использовать вне работы withAccount / withoutAccount',
    );
  }
}

// withAccount или withoutAccount вызван внутри работы другого (Н-1).
// Почему запрещено: на пуле pg вложенный вызов берёт второе соединение, его транзакция
// фиксируется отдельно от внешней (откат внешней её не отменит), а при полном пуле
// все внешние вызовы ждут друг друга, и сервер встаёт.
export class NestedTransactionError extends Error {
  override name = 'NestedTransactionError';
  constructor() {
    super(
      'withAccount / withoutAccount вызван внутри другой работы: передайте tx, а не открывайте новую транзакцию',
    );
  }
}

// Ошибка базы для остального кода (Н-2, docs/security/TASK-014.md). Только код SQLSTATE
// (например 23505: такая запись уже есть), имя ограничения и имя таблицы.
// Почему не исходная ошибка: в её тексте и полях значения параметров запроса (почта, хеш
// пароля) и подробности PostgreSQL (detail: «Key (email)=(...) already exists»), а ошибка
// уходит в журнал. Исходная ошибка не сохраняется и в cause по той же причине.
export class DatabaseError extends Error {
  override name = 'DatabaseError';
  readonly code: string | undefined;
  readonly constraint: string | undefined;
  readonly table: string | undefined;
  constructor(fields: {
    code: string | undefined;
    constraint: string | undefined;
    table: string | undefined;
  }) {
    super('ошибка базы данных');
    this.code = fields.code;
    this.constraint = fields.constraint;
    this.table = fields.table;
  }
}

// Строковое поле объекта или undefined. Ошибка драйвера приходит как unknown.
function stringField(value: unknown, field: string): string | undefined {
  if (typeof value !== 'object' || value === null || !(field in value)) {
    return undefined;
  }
  const fieldValue: unknown = Reflect.get(value, field);
  return typeof fieldValue === 'string' ? fieldValue : undefined;
}

// Код SQLSTATE: ровно пять цифр или заглавных латинских букв.
const sqlStatePattern = /^[0-9A-Z]{5}$/;

// Ошибка от базы (с кодом SQLSTATE) превращается в DatabaseError, остальные проходят как есть:
// ошибку, брошенную самой работой (правило предметной области, откат tx.rollback()),
// вызывающий должен получить без изменений.
// DrizzleQueryError превращается всегда, даже без кода (обрыв соединения): в её тексте параметры.
function toSafeError(error: unknown): unknown {
  const driverError = error instanceof DrizzleQueryError ? error.cause : error;
  const code = stringField(driverError, 'code');
  const isFromDatabase = code !== undefined && sqlStatePattern.test(code);
  if (!isFromDatabase && !(error instanceof DrizzleQueryError)) {
    return error;
  }
  return new DatabaseError({
    code: isFromDatabase ? code : undefined,
    constraint: stringField(driverError, 'constraint'),
    table: stringField(driverError, 'table'),
  });
}

// Один на процесс: сервер подключается к одной базе.
let currentRunner: TransactionRunner | undefined;

// Подключить базу. Возвращает функцию отключения.
// Только для connection.ts и помощника тестов: модулям импорт этого файла запрещён.
export function installTransactionRunner(runner: TransactionRunner): () => void {
  currentRunner = runner;
  return () => {
    if (currentRunner === runner) {
      currentRunner = undefined;
    }
  };
}

function runner(): TransactionRunner {
  if (currentRunner === undefined) {
    throw new DatabaseNotConnectedError();
  }
  return currentRunner;
}

const accountIdSchema = z.uuid();

// Работа с данными одного аккаунта. accountId берётся только из сессии (ТЗ, раздел 11).
// Внутри work не вызывать withAccount и withoutAccount: такой вызов бросает
// NestedTransactionError. Объект tx действует только до конца work.
// Первым запросом транзакции номер аккаунта кладётся в настройку app.account_id,
// по ней политики RLS отсекают строки других аккаунтов.
// true в set_config: настройка живёт только до конца транзакции. Почему так: соединения
// берутся из общего пула, и настройка уровня сеанса досталась бы следующему запросу
// на том же соединении, то есть другому клиенту.
export async function withAccount<T>(
  accountId: string,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> {
  // Проверка до базы: неверная строка в настройке уронила бы запрос ошибкой 22P02
  // с этой строкой в тексте ошибки.
  const parsed = accountIdSchema.safeParse(accountId);
  if (!parsed.success) {
    throw new InvalidAccountIdError();
  }
  return runTransaction(sql`select set_config('app.account_id', ${parsed.data}, true)`, work);
}

// Работа с таблицами без данных клиента: пользователи, сессии, одноразовые ссылки, указатели.
// Таблицы клиента отсюда не видны: аккаунт не задан, политика не пропускает ни одной строки.
// Пустой аккаунт ставится явно. Почему так: это страховка на случай, если на соединении
// всё же осталась настройка уровня сеанса; в коде сервера таких настроек нет (тест db-code-rules).
export async function withoutAccount<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
  return runTransaction(sql`select set_config('app.account_id', '', true)`, work);
}

// Помечает код, который выполняется внутри работы withAccount / withoutAccount.
// AsyncLocalStorage передаёт отметку во все await и обратные вызовы этой работы,
// но не в код снаружи: последовательные и параллельные вызовы друг друга не видят.
const insideWork = new AsyncLocalStorage<true>();

// Известные пределы охраны (closable и insideWork ниже):
// - tx.query.* (запросы по схеме связей Drizzle): схема связей сейчас не подключена
//   (Transaction с пустой схемой). При её подключении охрану проверить заново.
// - tx._.session и .prepare(): обходят обёртку (подготовленный запрос хранит соединение
//   напрямую). Запрещены правилом no-restricted-syntax в eslint.config.js
//   (sqlFromStringsSelectors, З-1 TASK-014).
// - withAccount из отложенного вызова (setTimeout и т. п.), запущенного внутри работы,
//   бросает NestedTransactionError даже после конца работы: AsyncLocalStorage передаёт
//   отметку insideWork в такой вызов.
//
// Обёртка над объектом, которая после закрытия бросает TransactionClosedError на любое
// обращение к его полям и методам. Почему обёрнута и session: построитель запроса
// (tx.select()...) запоминает session транзакции и обращается к ней при выполнении.
// Через обёрнутую session и запрос, собранный в работе, но выполненный после её конца,
// получает ошибку, а не уходит на соединение, которое уже вернулось в пул.
function closable<T extends object>(target: T, isClosed: () => boolean): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      if (isClosed()) {
        throw new TransactionClosedError();
      }
      const value: unknown = Reflect.get(object, property, receiver);
      if (property === 'session' && typeof value === 'object' && value !== null) {
        return closable(value, isClosed);
      }
      return value;
    },
  });
}

// Общая часть withAccount и withoutAccount: транзакция, первым запросом настройка аккаунта,
// затем работа. Ошибка базы наружу выходит только как DatabaseError.
async function runTransaction<T>(
  setAccount: SQL,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> {
  if (insideWork.getStore() === true) {
    throw new NestedTransactionError();
  }
  const run = runner();
  try {
    return await run(async (tx) => {
      // Флаг «транзакция закрыта»: ставится в finally, то есть после проверочного запроса
      // select 1 (или после ошибки работы либо запроса), но до фиксации или отката транзакции.
      let closed = false;
      try {
        await tx.execute(setAccount);
        const guarded = closable(tx, () => closed);
        const result = await insideWork.run(true, () => work(guarded));
        // Проверочный запрос перед фиксацией. Почему: если работа поймала ошибку SQL
        // и вернула значение, транзакция уже прервана, и на pg COMMIT молча стал бы откатом,
        // а вызывающий получил бы «успех». В прерванной транзакции этот запрос падает (25P02).
        await tx.execute(sql`select 1`);
        return result;
      } finally {
        closed = true;
      }
    });
  } catch (error) {
    throw toSafeError(error);
  }
}
