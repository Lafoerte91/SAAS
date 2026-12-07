import { z } from 'zod';

// Номер строки (пользователя, аккаунта) не UUID. Значение в текст не подставляется.
export class InvalidIdError extends Error {
  override name = 'InvalidIdError';
  constructor() {
    super('номер не UUID');
  }
}

const idSchema = z.uuid();

// Проверка номера на входе функций модулей (требование 11 docs/security/TASK-014.md).
// Возвращает номер в нижнем регистре: так номера сравниваются как строки без ошибок.
export function checkedId(id: string): string {
  const parsed = idSchema.safeParse(id);
  if (!parsed.success) {
    throw new InvalidIdError();
  }
  return parsed.data.toLowerCase();
}
