import { withoutAccount } from '../../db/index.ts';
import { ensureAccountOfUser } from './accounts.ts';
import { insertUserIfEmailFree, markEmailVerified } from './users.ts';

// Пользователь с уже подтверждённой почтой и своим аккаунтом (TASK-026). Нужен команде
// create-user: пока сервис писем не подключён (В-7), письмо подтверждения не уйдёт,
// и регистрация через сайт не завершится. Путь тот же, что у регистрации и подтверждения:
// пользователь в одной транзакции, аккаунт с владельцем в своей (ensureAccountOfUser
// досоздаёт его и при входе, если между шагами был сбой).
// Почта на входе уже нормализована схемой emailSchema.

export type VerifiedUserResult = { created: true; accountId: string } | { created: false };

export async function createVerifiedUser(input: {
  email: string;
  passwordHash: string;
}): Promise<VerifiedUserResult> {
  const userId = await withoutAccount(async (tx) => {
    const id = await insertUserIfEmailFree(tx, input);
    if (id !== undefined) {
      await markEmailVerified(tx, id);
    }
    return id;
  });
  if (userId === undefined) {
    return { created: false };
  }
  const [account] = await ensureAccountOfUser(userId);
  if (account === undefined) {
    // ensureAccountOfUser только что создал аккаунт: пустой список значит сбой в базе.
    throw new Error('аккаунт пользователя не создан');
  }
  return { created: true, accountId: account.accountId };
}
