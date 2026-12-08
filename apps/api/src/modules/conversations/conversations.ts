import { and, eq } from 'drizzle-orm';
import { conversations, conversationVisits, messages, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';
import type { MessengerPlatform } from '../platforms/platform.ts';

// Чаты и сообщения (ТЗ 7.5, 7.6, 9; TASK-024). Таблицы conversations, conversation_visits
// и messages принадлежат этому модулю. Все функции получают account_id и ограничивают
// им выборку, поверх этого строки другого аккаунта отсекает RLS.

export type ChatOfBot = {
  accountId: string;
  clientBotId: string;
  platform: MessengerPlatform;
  // Номер личного чата посетителя с ботом в мессенджере.
  messengerUserId: string;
};

// Найти чат посетителя с ботом или создать его. Возвращает номер чата.
// ON CONFLICT DO NOTHING, а не ловля ошибки 23505: ошибка прервала бы всю транзакцию.
export async function findOrCreateConversation(tx: Transaction, chat: ChatOfBot): Promise<string> {
  const account = checkedId(chat.accountId);
  const bot = checkedId(chat.clientBotId);
  const [created] = await tx
    .insert(conversations)
    .values({
      accountId: account,
      clientBotId: bot,
      platform: chat.platform,
      messengerUserId: chat.messengerUserId,
    })
    .onConflictDoNothing({
      target: [conversations.accountId, conversations.clientBotId, conversations.messengerUserId],
    })
    .returning({ id: conversations.id });
  if (created !== undefined) {
    return created.id;
  }
  const [existing] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        eq(conversations.accountId, account),
        eq(conversations.clientBotId, bot),
        eq(conversations.messengerUserId, chat.messengerUserId),
      ),
    );
  if (existing === undefined) {
    throw new Error('чат не найден и не создан');
  }
  return existing.id;
}

// Добавить визит к чату (ТЗ 7.5): новый визит это новая строка, история сохраняется.
// Тот же визит второй раз (повторный /start по той же ссылке) строку не добавляет.
export async function addVisitToConversation(
  tx: Transaction,
  accountId: string,
  conversationId: string,
  visitId: string,
): Promise<void> {
  await tx
    .insert(conversationVisits)
    .values({
      accountId: checkedId(accountId),
      conversationId: checkedId(conversationId),
      visitId: checkedId(visitId),
    })
    .onConflictDoNothing();
}

export type NewMessage = {
  direction: 'in' | 'out';
  type: 'text' | 'photo' | 'document' | 'voice' | 'other';
  text: string | null;
  fileRef: string | null;
};

export async function addMessage(
  tx: Transaction,
  accountId: string,
  conversationId: string,
  message: NewMessage,
): Promise<void> {
  await tx.insert(messages).values({
    accountId: checkedId(accountId),
    conversationId: checkedId(conversationId),
    ...message,
  });
}
