import { and, eq, sql } from 'drizzle-orm';
import { conversations, conversationVisits, messages, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';
import type { MessageSender, MessengerPlatform } from '../platforms/platform.ts';

// Чаты и сообщения (ТЗ 7.5, 7.6, 9; TASK-024, TASK-025). Таблицы conversations,
// conversation_visits и messages принадлежат этому модулю. Все функции получают account_id
// и ограничивают им выборку, поверх этого строки другого аккаунта отсекает RLS.

export type ChatOfBot = {
  accountId: string;
  clientBotId: string;
  platform: MessengerPlatform;
  // Номер личного чата посетителя с ботом в мессенджере.
  messengerUserId: string;
  // Имя и ник собеседника из этого сообщения (TASK-025).
  sender: MessageSender;
};

// Найти чат посетителя с ботом или создать его. Возвращает номер чата.
// Имя и ник собеседника обновляются каждым сообщением: человек мог их сменить.
// ON CONFLICT DO UPDATE, а не ловля ошибки 23505: ошибка прервала бы всю транзакцию.
export async function findOrCreateConversation(tx: Transaction, chat: ChatOfBot): Promise<string> {
  const [row] = await tx
    .insert(conversations)
    .values({
      accountId: checkedId(chat.accountId),
      clientBotId: checkedId(chat.clientBotId),
      platform: chat.platform,
      messengerUserId: chat.messengerUserId,
      visitorName: chat.sender.name,
      visitorUsername: chat.sender.username,
    })
    .onConflictDoUpdate({
      target: [conversations.accountId, conversations.clientBotId, conversations.messengerUserId],
      set: {
        visitorName: sql`excluded.visitor_name`,
        visitorUsername: sql`excluded.visitor_username`,
      },
    })
    .returning({ id: conversations.id });
  if (row === undefined) {
    throw new Error('чат не найден и не создан');
  }
  return row.id;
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
  // start: служебная строка «Посетитель начал чат» (TASK-025).
  type: 'text' | 'photo' | 'document' | 'voice' | 'other' | 'start';
  text: string | null;
  fileRef: string | null;
  fileName?: string | null;
  // У строки /start: визит, с которым пришёл посетитель.
  visitId?: string | null;
  // У исходящих: статус доставки.
  status?: 'sending' | 'sent' | 'failed';
};

// Записать сообщение и сдвинуть время последнего сообщения чата (сортировка списка чатов).
export async function addMessage(
  tx: Transaction,
  accountId: string,
  conversationId: string,
  message: NewMessage,
): Promise<void> {
  const account = checkedId(accountId);
  const conversation = checkedId(conversationId);
  await tx.insert(messages).values({
    accountId: account,
    conversationId: conversation,
    direction: message.direction,
    type: message.type,
    text: message.text,
    fileRef: message.fileRef,
    fileName: message.fileName ?? null,
    visitId:
      message.visitId === undefined || message.visitId === null ? null : checkedId(message.visitId),
    status: message.status ?? null,
  });
  await touchConversation(tx, account, conversation);
}

// Время последнего сообщения чата: время текущей транзакции, как у created_at сообщения.
export async function touchConversation(
  tx: Transaction,
  accountId: string,
  conversationId: string,
): Promise<void> {
  await tx
    .update(conversations)
    .set({ lastMessageAt: sql`now()` })
    .where(ownConversation(accountId, conversationId));
}

export function ownConversation(accountId: string, conversationId: string) {
  return and(
    eq(conversations.accountId, checkedId(accountId)),
    eq(conversations.id, checkedId(conversationId)),
  );
}
