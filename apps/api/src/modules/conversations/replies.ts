import { and, eq } from 'drizzle-orm';
import type { ChatMessage } from '@saas/shared';
import { conversations, messages, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';
import type { MessengerPlatform } from '../platforms/platform.ts';
import { toChatMessage } from './chats.ts';
import { touchConversation } from './conversations.ts';
import { microsOf } from './cursor.ts';

// Ответы менеджера из кабинета (решение В-11, TASK-025): запись сообщения «отправляется»,
// чтение для фоновой отправки, итог доставки.

const replyColumns = {
  id: messages.id,
  direction: messages.direction,
  type: messages.type,
  text: messages.text,
  fileName: messages.fileName,
  status: messages.status,
  error: messages.error,
  visitId: messages.visitId,
  createdAt: messages.createdAt,
  cursorMicros: microsOf(messages.createdAt),
};

export type CreatedReply = { message: ChatMessage; created: boolean };

// Записать ответ со статусом «отправляется». Тот же ключ повтора в этом чате второй раз:
// новой строки нет, возвращается уже записанное сообщение (created: false).
// ON CONFLICT DO NOTHING, а не ловля ошибки 23505: ошибка прервала бы всю транзакцию.
export async function createReply(
  tx: Transaction,
  accountId: string,
  chatId: string,
  text: string,
  clientKey: string,
): Promise<CreatedReply> {
  const account = checkedId(accountId);
  const chat = checkedId(chatId);
  const [row] = await tx
    .insert(messages)
    .values({
      accountId: account,
      conversationId: chat,
      direction: 'out',
      type: 'text',
      text,
      status: 'sending',
      clientKey,
    })
    .onConflictDoNothing({
      target: [messages.accountId, messages.conversationId, messages.clientKey],
    })
    .returning(replyColumns);
  if (row !== undefined) {
    await touchConversation(tx, account, chat);
    return { message: toChatMessage(row), created: true };
  }
  const existing = await findReply(tx, account, chat, clientKey);
  if (existing === undefined) {
    throw new Error('ответ не найден и не создан');
  }
  return { message: existing, created: false };
}

// Уже записанный ответ с этим ключом повтора в чате (TASK-027). Повтор с тем же ключом
// отдаёт его без проверки предела и бота: это тот же ответ, а не новый.
export async function findReply(
  tx: Transaction,
  accountId: string,
  chatId: string,
  clientKey: string,
): Promise<ChatMessage | undefined> {
  const [row] = await tx
    .select(replyColumns)
    .from(messages)
    .where(
      and(
        eq(messages.accountId, checkedId(accountId)),
        eq(messages.conversationId, checkedId(chatId)),
        eq(messages.clientKey, clientKey),
      ),
    );
  return row === undefined ? undefined : toChatMessage(row);
}

export type ReplyError = NonNullable<ChatMessage['error']>;

// Итог доставки ответа. Меняется только сообщение, которое ещё «отправляется»:
// повтор задачи не перепишет уже записанный итог.
export async function finishReply(
  tx: Transaction,
  accountId: string,
  messageId: string,
  error: ReplyError | null,
): Promise<ChatMessage | undefined> {
  const [row] = await tx
    .update(messages)
    .set(error === null ? { status: 'sent', error: null } : { status: 'failed', error })
    .where(and(ownMessage(accountId, messageId), eq(messages.status, 'sending')))
    .returning(replyColumns);
  return row === undefined ? undefined : toChatMessage(row);
}

// Что нужно для отправки ответа: текст, бот и номер чата посетителя в мессенджере.
// Только своё исходящее сообщение, которое ещё «отправляется».
export type ReplyToSend = {
  text: string;
  clientBotId: string;
  platform: MessengerPlatform;
  messengerUserId: string;
};

export async function readReplyToSend(
  tx: Transaction,
  accountId: string,
  messageId: string,
): Promise<ReplyToSend | undefined> {
  const [row] = await tx
    .select({
      text: messages.text,
      clientBotId: conversations.clientBotId,
      platform: conversations.platform,
      messengerUserId: conversations.messengerUserId,
    })
    .from(messages)
    .innerJoin(
      conversations,
      and(
        eq(conversations.accountId, messages.accountId),
        eq(conversations.id, messages.conversationId),
      ),
    )
    .where(
      and(
        ownMessage(accountId, messageId),
        eq(messages.direction, 'out'),
        eq(messages.status, 'sending'),
      ),
    );
  if (row === undefined || row.text === null) {
    return undefined;
  }
  return { ...row, text: row.text };
}

function ownMessage(accountId: string, messageId: string) {
  return and(eq(messages.accountId, checkedId(accountId)), eq(messages.id, checkedId(messageId)));
}
