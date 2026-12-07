import type { FastifyRequest } from 'fastify';
import { withAccount, withoutAccount, type Transaction } from '../../db/index.ts';
import { HttpError } from '../../http-error.ts';
import { readRoleInAccount, type AccountOfUser } from '../accounts/accounts.ts';
import { readCurrentSession } from './current-session.ts';
import { setCurrentAccount } from './sessions.ts';

// Обёртка для маршрутов кабинета (требование 9 docs/security/TASK-014.md).
//   Шаг 1: withoutAccount читает сессию (readCurrentSession).
//   Шаг 2: withAccount(текущий аккаунт сессии) первым запросом читает членство пользователя,
//          затем в той же транзакции выполняет работу.
// Шаги идут друг за другом, а не вложенно: вложенный вызов бросает NestedTransactionError.
// Почему членство проверяется в той же транзакции, что и работа: если членство удалят
// между шагами, работа его уже не увидит и не выполнится.
// Номер аккаунта только из сессии, никогда из тела, адреса или заголовка запроса (ТЗ 11).

export type Member = {
  userId: string;
  accountId: string;
  role: AccountOfUser['role'];
};

export type MemberOptions = {
  // owner: только владелец (оплата, приглашения, боты, CRM).
  role?: 'owner';
};

type Outcome<T> = { allowed: true; value: T } | { allowed: false; notMember: boolean };

export async function withMember<T>(
  request: FastifyRequest,
  work: (tx: Transaction, member: Member) => Promise<T>,
  options: MemberOptions = {},
): Promise<T> {
  const session = await readCurrentSession(request);
  const accountId = session.currentAccountId;
  if (accountId === null) {
    throw new HttpError(403, 'forbidden');
  }

  const outcome = await withAccount(accountId, async (tx): Promise<Outcome<T>> => {
    const role = await readRoleInAccount(tx, session.userId);
    if (role === undefined) {
      return { allowed: false, notMember: true };
    }
    if (options.role === 'owner' && role !== 'owner') {
      return { allowed: false, notMember: false };
    }
    return { allowed: true, value: await work(tx, { userId: session.userId, accountId, role }) };
  });

  if (!outcome.allowed) {
    // Пользователь больше не состоит в аккаунте: текущий аккаунт сессии обнуляется,
    // кабинет предложит выбрать другой. Отдельной транзакцией после шага 2: вложить нельзя.
    if (outcome.notMember) {
      await withoutAccount((tx) => setCurrentAccount(tx, session.idHash, null));
    }
    throw new HttpError(403, 'forbidden');
  }
  return outcome.value;
}
