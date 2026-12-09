import { and, eq, inArray, ne, type SQL, type SQLWrapper } from 'drizzle-orm';
import { conversations, conversationVisits, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';

// Визиты, привязанные к чатам аккаунта (TASK-027): подзапрос для очистки визитов,
// и визиты чатов удаляемого бота (TASK-033).
// Таблица conversation_visits принадлежит этому модулю, поэтому модуль визитов (widget)
// получает подзапрос отсюда, а не читает таблицу сам. Привязанный визит это источник чата,
// он хранится всегда.
// Почему отдельный файл: он ничего не импортирует из модуля widget, а widget/visits.ts
// импортирует его. Так между файлами модулей нет круга импортов.
export function linkedVisitIds(tx: Transaction, accountId: string): SQLWrapper {
  return tx
    .select({ visitId: conversationVisits.visitId })
    .from(conversationVisits)
    .where(eq(conversationVisits.accountId, checkedId(accountId)));
}

// Удаление бота (TASK-033): визиты, привязанные к чатам этого бота и ни к одному чату
// другого бота. Их удаляет модуль визитов в транзакции удаления бота. Визит, привязанный
// ещё и к чату другого бота, остаётся: это источник того чата.
// Сначала чаты бота блокируются до конца транзакции (FOR UPDATE). Почему: привязка визита
// к чату ждёт эту блокировку, поэтому разбор события, идущий одновременно, не привяжет
// к чату новый визит после того, как список составлен.
export async function lockChatsAndListVisitsOnlyOfBot(
  tx: Transaction,
  accountId: string,
  botId: string,
): Promise<string[]> {
  const account = checkedId(accountId);
  const bot = checkedId(botId);
  await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.accountId, account), eq(conversations.clientBotId, bot)))
    .for('update');
  const ofBot = await visitsOfChats(tx, account, eq(conversations.clientBotId, bot));
  if (ofBot.length === 0) {
    return [];
  }
  const ofOtherBots = new Set(
    await visitsOfChats(
      tx,
      account,
      and(ne(conversations.clientBotId, bot), inArray(conversationVisits.visitId, ofBot)),
    ),
  );
  return ofBot.filter((visitId) => !ofOtherBots.has(visitId));
}

// Визиты чатов аккаунта, подходящих под условие.
async function visitsOfChats(
  tx: Transaction,
  account: string,
  condition: SQL | undefined,
): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ visitId: conversationVisits.visitId })
    .from(conversationVisits)
    .innerJoin(
      conversations,
      and(
        eq(conversations.accountId, conversationVisits.accountId),
        eq(conversations.id, conversationVisits.conversationId),
      ),
    )
    .where(and(eq(conversationVisits.accountId, account), condition));
  return rows.map((row) => row.visitId);
}
