import { and, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { platformUpdates, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';

// Сырые события мессенджеров (ТЗ 9, 10; TASK-024). Таблица platform_updates принадлежит
// этому модулю. Позже сюда же пишут события MAX и CRM.

export type UpdateSource = 'telegram' | 'max' | 'bitrix24' | 'amocrm';

export type IncomingUpdate = {
  source: UpdateSource;
  botId: string;
  updateId: number;
  payload: unknown;
};

// isNew: событие записано впервые. needsJob: события нет в очереди или оно ещё не разобрано.
// Почему повтор неразобранного события снова ставится в очередь: задача ставится после записи
// события; если постановка не удалась, вебхук ответил ошибкой, Telegram повторит событие,
// и без новой задачи оно осталось бы неразобранным навсегда. Обработчик идемпотентный:
// событие с отметкой processed_at второй раз не разбирается.
export type SavedUpdate = { id: string; isNew: boolean; needsJob: boolean };

export async function saveUpdate(
  tx: Transaction,
  accountId: string,
  update: IncomingUpdate,
): Promise<SavedUpdate> {
  const account = checkedId(accountId);
  const bot = checkedId(update.botId);
  const [created] = await tx
    .insert(platformUpdates)
    .values({
      accountId: account,
      source: update.source,
      botId: bot,
      // Ссылка на бота клиента: событие удаляется каскадом вместе с ботом (TASK-033).
      // Пока события пишет только вебхук бота клиента (bots/webhook-routes.ts). События
      // бота сервиса и CRM (позже) пойдут без этой ссылки: у них bot_id не бот клиента.
      clientBotId: bot,
      updateId: update.updateId,
      payload: update.payload,
    })
    .onConflictDoNothing({
      target: [
        platformUpdates.accountId,
        platformUpdates.source,
        platformUpdates.botId,
        platformUpdates.updateId,
      ],
    })
    .returning({ id: platformUpdates.id });
  if (created !== undefined) {
    return { id: created.id, isNew: true, needsJob: true };
  }
  const [existing] = await tx
    .select({
      id: platformUpdates.id,
      processedAt: platformUpdates.processedAt,
      error: platformUpdates.error,
    })
    .from(platformUpdates)
    .where(
      and(
        eq(platformUpdates.accountId, account),
        eq(platformUpdates.source, update.source),
        eq(platformUpdates.botId, bot),
        eq(platformUpdates.updateId, update.updateId),
      ),
    );
  if (existing === undefined) {
    throw new Error('событие не записано и не найдено');
  }
  const settled = existing.processedAt !== null || existing.error !== null;
  return { id: existing.id, isNew: false, needsJob: !settled };
}

export type StoredUpdate = { source: UpdateSource; botId: string; payload: unknown };

// Неразобранное событие с блокировкой строки до конца транзакции (FOR UPDATE).
// Почему блокировка: две задачи одного события (см. SavedUpdate) не разберут его дважды,
// вторая дождётся первой и уже не найдёт событие без отметки.
export async function lockUnprocessedUpdate(
  tx: Transaction,
  accountId: string,
  updateId: string,
): Promise<StoredUpdate | undefined> {
  const [row] = await tx
    .select({
      source: platformUpdates.source,
      botId: platformUpdates.botId,
      payload: platformUpdates.payload,
    })
    .from(platformUpdates)
    .where(
      and(
        eq(platformUpdates.accountId, checkedId(accountId)),
        eq(platformUpdates.id, checkedId(updateId)),
        isNull(platformUpdates.processedAt),
      ),
    )
    .for('update');
  return row;
}

export async function markUpdateProcessed(
  tx: Transaction,
  accountId: string,
  updateId: string,
): Promise<void> {
  await tx
    .update(platformUpdates)
    .set({ processedAt: sql`now()`, error: null })
    .where(ownUpdate(accountId, updateId));
}

// Разбор не удался после всех повторов (ТЗ 10). code: постоянный код, не текст ошибки.
// Сырое событие остаётся, его можно разобрать заново.
export async function markUpdateFailed(
  tx: Transaction,
  accountId: string,
  updateId: string,
  code: string,
): Promise<void> {
  await tx.update(platformUpdates).set({ error: code }).where(ownUpdate(accountId, updateId));
}

// Фоновая очистка (TASK-027): удалить до limit событий аккаунта старше 30 дней (ТЗ 9),
// разобранных, неразобранных и с ошибкой. Возвращает, сколько удалено.
// Срок 30 дней стоит и в политике базы platform_updates_delete_old: моложе она удалить
// не даст. Менять срок только вместе с политикой (иначе пачка из строк, которые политика
// не пускает, ничего бы не удаляла).
export async function deleteOldUpdates(
  tx: Transaction,
  accountId: string,
  limit: number,
): Promise<number> {
  const account = checkedId(accountId);
  const batch = tx
    .select({ id: platformUpdates.id })
    .from(platformUpdates)
    .where(
      and(
        eq(platformUpdates.accountId, account),
        lt(platformUpdates.receivedAt, sql`now() - interval '30 days'`),
      ),
    )
    .limit(limit);
  const deleted = await tx
    .delete(platformUpdates)
    .where(and(eq(platformUpdates.accountId, account), inArray(platformUpdates.id, batch)))
    .returning({ id: platformUpdates.id });
  return deleted.length;
}

function ownUpdate(accountId: string, updateId: string) {
  return and(
    eq(platformUpdates.accountId, checkedId(accountId)),
    eq(platformUpdates.id, checkedId(updateId)),
  );
}
