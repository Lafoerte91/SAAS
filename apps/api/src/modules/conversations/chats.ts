import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { ChatMessage, ChatSummary, ChatVisit } from '@saas/shared';
import { conversations, conversationVisits, messages, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';
import { findBot, listBots } from '../bots/client-bots.ts';
import { listSites } from '../sites/sites.ts';
import { readVisits, type VisitDetails } from '../widget/visits.ts';
import { ownConversation } from './conversations.ts';
import { before, cursorOf, microsOf, type Cursor } from './cursor.ts';

// Чаты для кабинета (ТЗ 7.5, 7.6, 7.10; TASK-025): список, чат с визитами, история.
// Имя бота, адреса визитов и домены сайтов берутся функциями модулей bots, widget и sites:
// модуль не читает чужие таблицы напрямую (ТЗ 4.1).

// Размеры страниц: список чатов и история.
export const CHATS_PAGE_SIZE = 30;
export const MESSAGES_PAGE_SIZE = 50;

// Последнее сообщение в списке чатов обрезается: целиком текст есть в истории.
const PREVIEW_LENGTH = 200;

export type Page<T> = { items: T[]; nextCursor: string | null };

// ---------- Сообщения ----------

const messageColumns = {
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

type MessageRow = {
  id: string;
  direction: ChatMessage['direction'];
  type: ChatMessage['type'];
  text: string | null;
  fileName: string | null;
  status: ChatMessage['status'];
  error: ChatMessage['error'];
  visitId: string | null;
  createdAt: Date;
};

// Номер ссылки на файл (file_id) в ответ не входит: кабинету он не нужен (заметки security
// TASK-024: файлы скачиваются только через свой сервер, отдельной задачей).
export function toChatMessage(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    direction: row.direction,
    type: row.type,
    text: row.text,
    fileName: row.fileName,
    status: row.status,
    error: row.error,
    visitId: row.visitId,
    createdAt: row.createdAt.toISOString(),
  };
}

// Страница истории чата, от новых к старым. undefined: чата нет в этом аккаунте.
export async function listMessages(
  tx: Transaction,
  accountId: string,
  chatId: string,
  cursor: Cursor | undefined,
): Promise<Page<ChatMessage> | undefined> {
  if ((await botOfChat(tx, accountId, chatId)) === undefined) {
    return undefined;
  }
  const conditions = [
    eq(messages.accountId, checkedId(accountId)),
    eq(messages.conversationId, checkedId(chatId)),
  ];
  if (cursor !== undefined) {
    conditions.push(before(messages.createdAt, messages.id, cursor));
  }
  const rows = await tx
    .select(messageColumns)
    .from(messages)
    .where(and(...conditions))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(MESSAGES_PAGE_SIZE + 1);
  return pageOf(rows, MESSAGES_PAGE_SIZE, toChatMessage);
}

// Последнее сообщение каждого чата (DISTINCT ON: первая строка по каждому чату).
async function lastMessages(
  tx: Transaction,
  accountId: string,
  chatIds: string[],
): Promise<Map<string, ChatMessage>> {
  if (chatIds.length === 0) {
    return new Map();
  }
  const rows = await tx
    .selectDistinctOn([messages.conversationId], {
      ...messageColumns,
      conversationId: messages.conversationId,
    })
    .from(messages)
    .where(
      and(
        eq(messages.accountId, checkedId(accountId)),
        inArray(messages.conversationId, chatIds.map(checkedId)),
      ),
    )
    .orderBy(messages.conversationId, desc(messages.createdAt), desc(messages.id));
  return new Map(rows.map((row) => [row.conversationId, preview(toChatMessage(row))]));
}

function preview(message: ChatMessage): ChatMessage {
  return { ...message, text: message.text?.slice(0, PREVIEW_LENGTH) ?? null };
}

// ---------- Чаты ----------

const chatColumns = {
  id: conversations.id,
  platform: conversations.platform,
  clientBotId: conversations.clientBotId,
  visitorName: conversations.visitorName,
  visitorUsername: conversations.visitorUsername,
  lastMessageAt: conversations.lastMessageAt,
  cursorMicros: microsOf(conversations.lastMessageAt),
};

type ChatRow = {
  id: string;
  platform: ChatSummary['platform'];
  clientBotId: string;
  visitorName: string | null;
  visitorUsername: string | null;
  lastMessageAt: Date;
};

// Страница списка чатов аккаунта, по времени последнего сообщения, новые первыми.
export async function listChats(
  tx: Transaction,
  accountId: string,
  cursor: Cursor | undefined,
): Promise<Page<ChatSummary>> {
  const account = checkedId(accountId);
  const conditions = [eq(conversations.accountId, account)];
  if (cursor !== undefined) {
    conditions.push(before(conversations.lastMessageAt, conversations.id, cursor));
  }
  const rows = await tx
    .select(chatColumns)
    .from(conversations)
    .where(and(...conditions))
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
    .limit(CHATS_PAGE_SIZE + 1);
  const page = pageOf(rows, CHATS_PAGE_SIZE, (row) => row);
  const summaries = await summariesOf(tx, account, page.items);
  return { items: summaries, nextCursor: page.nextCursor };
}

export type ChatDetail = { chat: ChatSummary; botActive: boolean; visits: ChatVisit[] };

// Чат целиком: шапка, можно ли отвечать, все визиты (новые первыми).
// undefined: чата нет в этом аккаунте.
export async function readChat(
  tx: Transaction,
  accountId: string,
  chatId: string,
): Promise<ChatDetail | undefined> {
  const [row] = await tx
    .select(chatColumns)
    .from(conversations)
    .where(ownConversation(accountId, chatId));
  if (row === undefined) {
    return undefined;
  }
  const links = await tx
    .select({ visitId: conversationVisits.visitId })
    .from(conversationVisits)
    .where(
      and(
        eq(conversationVisits.accountId, checkedId(accountId)),
        eq(conversationVisits.conversationId, row.id),
      ),
    )
    .orderBy(desc(conversationVisits.createdAt), desc(conversationVisits.visitId));
  const visits = await chatVisits(
    tx,
    accountId,
    links.map((link) => link.visitId),
  );
  const [chat] = await summariesOf(tx, accountId, [row]);
  const bot = await findBot(tx, accountId, row.clientBotId);
  if (chat === undefined) {
    return undefined;
  }
  return { chat, botActive: bot?.status === 'active', visits };
}

// Отметка «чат просмотрен». false: чата нет в этом аккаунте.
export async function markChatRead(
  tx: Transaction,
  accountId: string,
  chatId: string,
): Promise<boolean> {
  const updated = await tx
    .update(conversations)
    .set({ lastReadAt: sql`now()` })
    .where(ownConversation(accountId, chatId))
    .returning({ id: conversations.id });
  return updated.length > 0;
}

// Бот чата. undefined: чата нет в этом аккаунте.
export async function botOfChat(
  tx: Transaction,
  accountId: string,
  chatId: string,
): Promise<string | undefined> {
  const [row] = await tx
    .select({ botId: conversations.clientBotId })
    .from(conversations)
    .where(ownConversation(accountId, chatId));
  return row?.botId;
}

// Строки чатов в ответ кабинету: имя бота, последнее сообщение, последний визит.
async function summariesOf(
  tx: Transaction,
  accountId: string,
  rows: ChatRow[],
): Promise<ChatSummary[]> {
  const chatIds = rows.map((row) => row.id);
  const usernames = new Map((await listBots(tx, accountId)).map((bot) => [bot.id, bot.username]));
  const last = await lastMessages(tx, accountId, chatIds);
  const lastVisits = await lastVisitsOf(tx, accountId, chatIds);
  const unread = await unreadChatIds(tx, accountId, chatIds);
  return rows.map((row) => {
    const botUsername = usernames.get(row.clientBotId);
    if (botUsername === undefined) {
      // Не бывает: чат удаляется вместе с ботом (каскад в базе).
      throw new Error('бот чата не найден');
    }
    return {
      id: row.id,
      platform: row.platform,
      botUsername,
      visitorName: row.visitorName,
      visitorUsername: row.visitorUsername,
      lastMessage: last.get(row.id) ?? null,
      lastMessageAt: row.lastMessageAt.toISOString(),
      hasUnread: unread.has(row.id),
      lastVisit: lastVisits.get(row.id) ?? null,
    };
  });
}

// Чаты, где есть входящие позже отметки просмотра (решение TASK-025: одна отметка на чат).
// Сравнение в базе: время там точнее, чем Date в JavaScript.
async function unreadChatIds(
  tx: Transaction,
  accountId: string,
  chatIds: string[],
): Promise<Set<string>> {
  if (chatIds.length === 0) {
    return new Set();
  }
  const account = checkedId(accountId);
  const rows = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .innerJoin(
      messages,
      and(
        eq(messages.accountId, conversations.accountId),
        eq(messages.conversationId, conversations.id),
      ),
    )
    .where(
      and(
        eq(conversations.accountId, account),
        inArray(conversations.id, chatIds.map(checkedId)),
        eq(messages.direction, 'in'),
        sql`${messages.createdAt} > coalesce(${conversations.lastReadAt}, '-infinity'::timestamptz)`,
      ),
    )
    .groupBy(conversations.id);
  return new Set(rows.map((row) => row.id));
}

// Последний привязанный визит каждого чата.
async function lastVisitsOf(
  tx: Transaction,
  accountId: string,
  chatIds: string[],
): Promise<Map<string, ChatVisit>> {
  if (chatIds.length === 0) {
    return new Map();
  }
  const links = await tx
    .selectDistinctOn([conversationVisits.conversationId], {
      conversationId: conversationVisits.conversationId,
      visitId: conversationVisits.visitId,
    })
    .from(conversationVisits)
    .where(
      and(
        eq(conversationVisits.accountId, checkedId(accountId)),
        inArray(conversationVisits.conversationId, chatIds),
      ),
    )
    .orderBy(
      conversationVisits.conversationId,
      desc(conversationVisits.createdAt),
      desc(conversationVisits.visitId),
    );
  const visits = await chatVisits(
    tx,
    accountId,
    links.map((link) => link.visitId),
  );
  const byId = new Map(visits.map((visit) => [visit.id, visit]));
  const result = new Map<string, ChatVisit>();
  for (const link of links) {
    const visit = byId.get(link.visitId);
    if (visit !== undefined) {
      result.set(link.conversationId, visit);
    }
  }
  return result;
}

// Визиты в порядке номеров visitIds, с доменом сайта.
async function chatVisits(
  tx: Transaction,
  accountId: string,
  visitIds: string[],
): Promise<ChatVisit[]> {
  if (visitIds.length === 0) {
    return [];
  }
  const details = new Map(
    (await readVisits(tx, accountId, visitIds)).map((visit) => [visit.id, visit]),
  );
  const domains = new Map((await listSites(tx, accountId)).map((site) => [site.id, site.domain]));
  const result: ChatVisit[] = [];
  for (const id of visitIds) {
    const visit = details.get(id);
    const domain = visit === undefined ? undefined : domains.get(visit.siteId);
    if (visit !== undefined && domain !== undefined) {
      result.push(toChatVisit(visit, domain));
    }
  }
  return result;
}

function toChatVisit(visit: VisitDetails, siteDomain: string): ChatVisit {
  return {
    id: visit.id,
    siteDomain,
    landingUrl: visit.landingUrl,
    pageUrl: visit.pageUrl,
    referrer: visit.referrer,
    utmSource: visit.utmSource,
    utmMedium: visit.utmMedium,
    utmCampaign: visit.utmCampaign,
    utmContent: visit.utmContent,
    utmTerm: visit.utmTerm,
    yclid: visit.yclid,
    clientId: visit.clientIdYm,
    createdAt: visit.createdAt.toISOString(),
  };
}

// Страница из size + 1 строк: лишняя строка значит «есть следующая страница».
function pageOf<Row extends { id: string; cursorMicros: string }, T>(
  rows: Row[],
  size: number,
  convert: (row: Row) => T,
): Page<T> {
  const items = rows.slice(0, size);
  const last = items.at(-1);
  const nextCursor = rows.length > size && last !== undefined ? cursorOf(last) : null;
  return { items: items.map(convert), nextCursor };
}
