import { sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { chatCursorSchema } from '@saas/shared';

// Курсор страниц списка чатов и истории (TASK-025): «время в микросекундах_номер строки».
// Следующая страница: строки строго раньше пары (время, номер) последней строки страницы.
// Почему пара, а не только время: у нескольких строк время может совпасть (одна транзакция),
// и по одному времени строки на границе страниц терялись бы или повторялись.
// Почему микросекунды: база хранит время с точностью до микросекунды, Date в JavaScript
// только до миллисекунды. Значение берётся из базы строкой и возвращается в базу без Date.

export type Cursor = { micros: string; id: string };

// Курсор уже проверен схемой маршрута (chatCursorSchema).
export function parseCursor(value: string): Cursor {
  const parsed = chatCursorSchema.parse(value);
  const [micros = '', id = ''] = parsed.split('_');
  return { micros, id };
}

export function cursorOf(row: { cursorMicros: string; id: string }): string {
  return `${row.cursorMicros}_${row.id}`;
}

// Время колонки в микросекундах строкой: для курсора последней строки страницы.
// extract(epoch ...) в PostgreSQL 14+ возвращает numeric, точно, без округления double.
export function microsOf(column: AnyColumn): SQL<string> {
  return sql<string>`(extract(epoch from ${column}) * 1000000)::bigint::text`;
}

// Условие «строка раньше курсора». Значения курсора уходят параметрами запроса.
export function before(time: AnyColumn, id: AnyColumn, cursor: Cursor): SQL {
  return sql`(${time}, ${id}) < (timestamptz 'epoch' + ${cursor.micros}::bigint * interval '1 microsecond', ${cursor.id}::uuid)`;
}
