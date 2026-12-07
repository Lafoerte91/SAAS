import type { z } from 'zod';

// Ошибки проверки формы по полям: путь поля ('button.color') → текст ошибки.
// Тексты берутся из общих схем (packages/shared), они на русском. Для поля первая ошибка.
export type FieldErrors = Record<string, string>;

export function fieldErrors(error: z.ZodError): FieldErrors {
  const result: FieldErrors = {};
  for (const issue of error.issues) {
    const path = issue.path.map(String).join('.');
    if (!Object.hasOwn(result, path)) {
      result[path] = issue.message;
    }
  }
  return result;
}
