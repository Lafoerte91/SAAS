import { db } from './db.ts';
import { generateVisitCode } from './visit-code.ts';

// Визиты (шаг 9). Таблица принадлежит этому модулю.

// Сколько раз пробовать новый код, если он совпал с уже занятым на этом сайте.
// Совпадение почти невозможно (62 в 16-й степени вариантов), пяти попыток с запасом.
const CODE_ATTEMPTS = 5;

export type VisitInput = { platform: 'telegram' | 'max'; utmSource?: string; pageUrl?: string };

// Создать визит и вернуть его код. on conflict do nothing: если код занят, вставки нет,
// строк не вернулось, и берём новый код. Ошибку базы здесь не ждём и не ловим.
export async function createVisit(siteId: number, input: VisitInput): Promise<string> {
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
    const result = await db.query<{ code: string }>(
      `insert into visits (site_id, code, platform, utm_source, page_url)
       values ($1, $2, $3, $4, $5)
       on conflict (site_id, code) do nothing
       returning code`,
      [siteId, generateVisitCode(), input.platform, input.utmSource ?? null, input.pageUrl ?? null],
    );
    const row = result.rows[0];
    if (row !== undefined) {
      return row.code;
    }
  }
  throw new Error('код визита не создан: все попытки совпали с существующими');
}

// Сколько визитов у сайта (для тестов и проверок).
export async function countVisits(siteId: number): Promise<number> {
  const result = await db.query<{ total: number }>(
    'select count(*)::int as total from visits where site_id = $1',
    [siteId],
  );
  return result.rows[0]?.total ?? 0;
}
