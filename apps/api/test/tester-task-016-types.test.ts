import { sql } from 'drizzle-orm';
import type { PgQueryResultHKT, PgTransaction } from 'drizzle-orm/pg-core';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { accounts, type Transaction } from '../src/db/index.ts';

// tester: TASK-016, суженный тип Transaction (Н-7г).
// Проверки работают при проверке типов (npx tsc --noEmit -p apps/api, npm run lint):
// строка с @ts-expect-error без ошибки типов сама ошибка для tsc. Функции ниже не вызываются.

// Полная транзакция Drizzle: такой тип работа получить не должна.
type FullTransaction = PgTransaction<
  PgQueryResultHKT,
  Record<string, never>,
  ExtractTablesWithRelations<Record<string, never>>
>;

export function executeWithStrings(tx: Transaction): void {
  // @ts-expect-error строковый литерал в execute
  void tx.execute('select 1');
  // @ts-expect-error шаблонная строка без sql`...`
  void tx.execute(`select ${1}`);
  // @ts-expect-error строка в execute с параметром типа строки
  void tx.execute<{ n: number }>('select 1 as n');
  // @ts-expect-error строковый литерал в execute точки сохранения
  void tx.transaction(async (savepoint) => savepoint.execute('select 1'));
}

export function internalField(tx: Transaction): void {
  // @ts-expect-error поле _ недоступно
  void tx._;
  // @ts-expect-error поле _ через скобки
  void tx['_'];
  // @ts-expect-error session из _ тоже недоступна
  void tx._.session;
}

export function transactionWithWrongWork(tx: Transaction): void {
  // @ts-expect-error работа не функция
  void tx.transaction('select 1');
  // @ts-expect-error работа возвращает не обещание
  void tx.transaction(() => 1);
  // @ts-expect-error работа ждёт полную транзакцию Drizzle (с _ и execute(строка))
  void tx.transaction(async (savepoint: FullTransaction) => savepoint.execute('select 1'));
  // @ts-expect-error работа ждёт параметр другого типа
  void tx.transaction(async (savepoint: string) => savepoint.length);
  // @ts-expect-error без работы
  void tx.transaction();
}

describe('tester: тип Transaction (TASK-016, Н-7г)', () => {
  it('у транзакции нет поля _, execute принимает только SQLWrapper', () => {
    expectTypeOf<Transaction>().not.toHaveProperty('_');
    expectTypeOf(sql`select 1`).toExtend<Parameters<Transaction['execute']>[0]>();
  });

  it('точка сохранения получает тот же суженный тип, а не полный', () => {
    type Work = Parameters<Transaction['transaction']>[0];
    expectTypeOf<Parameters<Work>[0]>().toEqualTypeOf<Transaction>();
    expectTypeOf<Transaction>().not.toExtend<FullTransaction>();
  });

  it('разрешённые вызовы компилируются: построитель, sql`...`, точка сохранения', () => {
    function allowed(tx: Transaction) {
      return [
        tx.select().from(accounts),
        tx.execute(sql`select 1`),
        tx.transaction(async (savepoint) => savepoint.select().from(accounts)),
      ];
    }
    expectTypeOf(allowed).toBeFunction();
    expect(typeof executeWithStrings).toBe('function');
    expect(typeof internalField).toBe('function');
    expect(typeof transactionWithWrongWork).toBe('function');
  });
});
