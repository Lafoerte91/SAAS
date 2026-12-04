import { visitCodeSchema } from './visit-code.ts';

export type StartPayload = { kind: 'visit' | 'link' | 'user'; code: string };

// Приставки кодов из команды /start (ТЗ 6.4). Сравниваются точно, с учётом регистра.
const PREFIXES = [
  { prefix: 'v_', kind: 'visit' },
  { prefix: 'l_', kind: 'link' },
  { prefix: 'u_', kind: 'user' },
] as const;

// Разбирает строку после /start. Неправильная строка даёт null.
// Строку намеренно не обрезаем, не меняем регистр и не нормализуем (docs/security/TASK-015.md,
// Б-1 и Б-2): иначе в базу пойдёт не тот код, что пришёл, и проверка станет мягче, чем схема.
export function parseStartPayload(text: unknown): StartPayload | null {
  if (typeof text !== 'string') return null;
  for (const { prefix, kind } of PREFIXES) {
    if (text.startsWith(prefix)) {
      const code = text.slice(prefix.length);
      return visitCodeSchema.safeParse(code).success ? { kind, code } : null;
    }
  }
  return null;
}
