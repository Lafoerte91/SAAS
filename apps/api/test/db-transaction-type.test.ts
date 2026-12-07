import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { accounts, type Transaction } from '../src/db/index.ts';

// Н-7г (docs/security/TASK-014.md, повторная проверка; TASK-016): тип Transaction,
// который получает работа, сужен. Drizzle принимает в execute и строку, и выполняет её
// как есть (это sql.raw), а поле _ ведёт к session мимо охраны. ESLint ловит только
// строку, шаблон и склейку прямо в скобках; String(x), x.join(' '), c ? 'a' : x
// и tx['execute'](...) он не видит. Тип ловит все такие случаи.
//
// Эта проверка работает при проверке типов (npx tsc --noEmit -p apps/api, npm run lint),
// а не при запуске vitest: строка с @ts-expect-error без ошибки типов сама ошибка для tsc.
// Функция ниже не вызывается: важно только, что она компилируется.
export function transactionTypeChecks(tx: Transaction, text: string, flag: boolean): void {
  // @ts-expect-error строка в execute: запрещено типом (Т-1)
  void tx.execute(text);
  // @ts-expect-error строка через String(): то же
  void tx.execute(String(text));
  // @ts-expect-error условное выражение со строкой: то же
  void tx.execute(flag ? 'select 1' : text);
  // @ts-expect-error склейка через join: то же
  void tx.execute(['select', text].join(' '));
  // @ts-expect-error обращение через скобки: тип тот же
  void tx['execute'](text);
  // @ts-expect-error внутреннее поле Drizzle _ (через него видна session)
  void tx._;

  // Разрешено: шаблон sql`...` с параметрами и запросы построителя.
  void tx.execute(sql`select ${text}`);
  void tx.execute<{ name: string }>(sql`select ${text} as name`);
  void tx.select().from(accounts);

  // Точка сохранения получает тот же суженный тип.
  void tx.transaction(async (savepoint) => {
    // @ts-expect-error строка в execute точки сохранения
    void savepoint.execute(text);
    // @ts-expect-error поле _ точки сохранения
    void savepoint._;
    return savepoint.select().from(accounts);
  });
}

describe('тип Transaction (Н-7г)', () => {
  it('проверки типов лежат в transactionTypeChecks (их проверяет tsc)', () => {
    expect(typeof transactionTypeChecks).toBe('function');
  });
});
