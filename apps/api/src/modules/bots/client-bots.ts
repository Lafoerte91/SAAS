import { randomUUID } from 'node:crypto';
import { and, asc, count, eq, inArray, sql } from 'drizzle-orm';
import type { ClientBot } from '@saas/shared';
import {
  botDeletions,
  botWebhooks,
  clientBotReadColumns,
  clientBots,
  siteBots,
  type Transaction,
} from '../../db/index.ts';
import { checkedId } from '../../ids.ts';
import { lockChatsAndListVisitsOnlyOfBot } from '../conversations/linked-visits.ts';
import type { MessengerPlatform } from '../platforms/platform.ts';
import { deleteVisitsOfDeletedBot } from '../widget/visits.ts';

// Боты клиента (ТЗ 7.6, TASK-024). Таблицы client_bots, site_bots, указатель bot_webhooks
// и отметка удаления bot_deletions (TASK-033) принадлежат этому модулю. Все функции получают account_id (из сессии или из указателя
// вебхука) и ограничивают им выборку, поверх этого строки другого аккаунта отсекает RLS.

// Предел ботов на аккаунт. Почему он есть: каждый бот это вебхук и запросы к Telegram,
// без предела одна учётная запись могла бы подключить их сколько угодно.
export const MAX_BOTS_PER_ACCOUNT = 10;

export type BotStatus = ClientBot['status'];

type BotRow = {
  id: string;
  platform: MessengerPlatform;
  username: string;
  status: BotStatus;
  welcomeText: string;
  createdAt: Date;
};

// Контекст шифрования токена: строка конкретного бота (см. src/token-cipher.ts).
export function tokenContext(botId: string): string {
  return `client_bots:${checkedId(botId)}`;
}

export async function listBots(tx: Transaction, accountId: string): Promise<ClientBot[]> {
  const account = checkedId(accountId);
  const rows = await tx
    .select(clientBotReadColumns)
    .from(clientBots)
    .where(eq(clientBots.accountId, account))
    .orderBy(asc(clientBots.createdAt), asc(clientBots.username));
  const links = await tx
    .select({ botId: siteBots.clientBotId, siteId: siteBots.siteId })
    .from(siteBots)
    .where(eq(siteBots.accountId, account));
  return rows.map((row) => toClientBot(row, sitesOf(links, row.id)));
}

export async function findBot(
  tx: Transaction,
  accountId: string,
  botId: string,
): Promise<ClientBot | undefined> {
  const [row] = await tx
    .select(clientBotReadColumns)
    .from(clientBots)
    .where(ownBot(accountId, botId));
  if (row === undefined) {
    return undefined;
  }
  const links = await tx
    .select({ botId: siteBots.clientBotId, siteId: siteBots.siteId })
    .from(siteBots)
    .where(and(eq(siteBots.accountId, checkedId(accountId)), eq(siteBots.clientBotId, row.id)));
  return toClientBot(row, sitesOf(links, row.id));
}

// Новый бот или новые данные уже известного (отключённого) бота того же аккаунта.
export type BotCredentials = {
  platform: MessengerPlatform;
  messengerBotId: string;
  username: string;
  // Зашифровать токен для строки бота с этим номером.
  encryptToken: (botId: string) => string;
  webhookSecretHash: string;
  welcomeText: string;
};

export type SaveBotResult = { botId: string } | 'already_connected' | 'limit_reached';

// Записать бота до установки вебхука, со статусом disconnected. Почему до вебхука:
// уникальный ключ (platform, messenger_bot_id) проверяет, что бот не подключён в другом
// аккаунте; вебхук, поставленный раньше, перехватил бы сообщения чужого бота.
// Почему disconnected: active ставит activateBot после удачного setWebhook. Если вебхук
// не поставился, бот остаётся отключённым, а повторное подключение тем же токеном пройдёт.
export async function saveBot(
  tx: Transaction,
  accountId: string,
  input: BotCredentials,
): Promise<SaveBotResult> {
  const account = checkedId(accountId);
  // Блокировка по аккаунту до конца транзакции: два одновременных подключения не превысят предел.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`client_bots:${account}`}))`);
  const [existing] = await tx
    .select({ id: clientBots.id, status: clientBots.status })
    .from(clientBots)
    .where(
      and(
        eq(clientBots.accountId, account),
        eq(clientBots.platform, input.platform),
        eq(clientBots.messengerBotId, input.messengerBotId),
      ),
    );
  if (existing?.status === 'active') {
    return 'already_connected';
  }
  if (existing !== undefined) {
    await tx
      .update(clientBots)
      .set({
        username: input.username,
        tokenEncrypted: input.encryptToken(existing.id),
        webhookSecretHash: input.webhookSecretHash,
      })
      .where(ownBot(account, existing.id));
    return { botId: existing.id };
  }
  if ((await countBots(tx, account)) >= MAX_BOTS_PER_ACCOUNT) {
    return 'limit_reached';
  }
  // Номер строки задаём сами: он нужен для шифрования токена до вставки.
  const botId = randomUUID();
  await tx.insert(clientBots).values({
    id: botId,
    accountId: account,
    platform: input.platform,
    messengerBotId: input.messengerBotId,
    username: input.username,
    tokenEncrypted: input.encryptToken(botId),
    webhookSecretHash: input.webhookSecretHash,
    status: 'disconnected',
    welcomeText: input.welcomeText,
  });
  // Указатель для вебхука в той же транзакции: бот без указателя не появится.
  await tx.insert(botWebhooks).values({ clientBotId: botId, accountId: account });
  return { botId };
}

async function countBots(tx: Transaction, accountId: string): Promise<number> {
  const [total] = await tx
    .select({ value: count() })
    .from(clientBots)
    .where(eq(clientBots.accountId, accountId));
  return total?.value ?? 0;
}

// Сменить статус. false: бота нет в этом аккаунте.
export async function setBotStatus(
  tx: Transaction,
  accountId: string,
  botId: string,
  status: BotStatus,
): Promise<boolean> {
  const updated = await tx
    .update(clientBots)
    .set({ status })
    .where(ownBot(accountId, botId))
    .returning({ id: clientBots.id });
  return updated.length > 0;
}

export async function setWelcomeText(
  tx: Transaction,
  accountId: string,
  botId: string,
  welcomeText: string,
): Promise<boolean> {
  const updated = await tx
    .update(clientBots)
    .set({ welcomeText })
    .where(ownBot(accountId, botId))
    .returning({ id: clientBots.id });
  return updated.length > 0;
}

// Удалить бота вместе с данными его посетителей (TASK-033), всё в транзакции tx:
// либо удалено всё, либо ничего. false: бота нет в этом аккаунте.
// 1. Строка бота блокируется (FOR UPDATE): пока идёт удаление, к боту не добавится новый чат
//    или событие (их ссылка на бота ждёт блокировку, а после удаления бота не пройдёт).
// 2. Модуль чатов блокирует чаты бота и даёт визиты, привязанные только к ним.
// 3. Отметка удаления: с ней политика базы пускает удаление этих свежих визитов.
// 4. Визиты удаляет модуль визитов.
// 5. Удаление строки бота. Каскадом база удаляет привязки к сайтам, указатель вебхука,
//    чаты, сообщения, привязки визитов, исходные записи событий бота и саму отметку.
export async function deleteBot(
  tx: Transaction,
  accountId: string,
  botId: string,
): Promise<boolean> {
  const account = checkedId(accountId);
  const bot = checkedId(botId);
  const [locked] = await tx
    .select({ id: clientBots.id })
    .from(clientBots)
    .where(ownBot(account, bot))
    .for('update');
  if (locked === undefined) {
    return false;
  }
  const visitIds = await lockChatsAndListVisitsOnlyOfBot(tx, account, bot);
  await tx.insert(botDeletions).values({ accountId: account, clientBotId: bot });
  await deleteVisitsOfDeletedBot(tx, account, visitIds);
  await tx.delete(clientBots).where(ownBot(account, bot));
  return true;
}

// Зашифрованный токен и то, что нужно для отправки и отключения. Только по одному боту.
export type BotSecrets = {
  platform: MessengerPlatform;
  status: BotStatus;
  tokenEncrypted: string;
  welcomeText: string;
};

export async function readBotSecrets(
  tx: Transaction,
  accountId: string,
  botId: string,
): Promise<BotSecrets | undefined> {
  const [row] = await tx
    .select({
      platform: clientBots.platform,
      status: clientBots.status,
      tokenEncrypted: clientBots.tokenEncrypted,
      welcomeText: clientBots.welcomeText,
    })
    .from(clientBots)
    .where(ownBot(accountId, botId));
  return row;
}

// Привязать бота к сайтам: ровно этот список. Сайт, привязанный к другому боту того же
// мессенджера, переходит к этому боту (у сайта один бот каждого мессенджера, ТЗ 7.6).
// Сайты уже проверены вызывающим: они есть в этом аккаунте.
export async function setBotSites(
  tx: Transaction,
  accountId: string,
  botId: string,
  platform: MessengerPlatform,
  siteIds: string[],
): Promise<void> {
  const account = checkedId(accountId);
  const bot = checkedId(botId);
  const sites = siteIds.map(checkedId);
  await tx
    .delete(siteBots)
    .where(and(eq(siteBots.accountId, account), eq(siteBots.clientBotId, bot)));
  if (sites.length === 0) {
    return;
  }
  await tx
    .delete(siteBots)
    .where(
      and(
        eq(siteBots.accountId, account),
        eq(siteBots.platform, platform),
        inArray(siteBots.siteId, sites),
      ),
    );
  await tx
    .insert(siteBots)
    .values(sites.map((siteId) => ({ accountId: account, siteId, platform, clientBotId: bot })));
}

// Привязан ли сайт к боту. Для /start: визит засчитывается, только если его сайт
// ведёт к этому боту (критерий TASK-024).
export async function isSiteOfBot(
  tx: Transaction,
  accountId: string,
  botId: string,
  siteId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ siteId: siteBots.siteId })
    .from(siteBots)
    .where(
      and(
        eq(siteBots.accountId, checkedId(accountId)),
        eq(siteBots.clientBotId, checkedId(botId)),
        eq(siteBots.siteId, checkedId(siteId)),
      ),
    );
  return row !== undefined;
}

// Мессенджеры сайта для скрипта виджета: только активные боты. Имя бота нужно для ссылки.
export async function activeMessengersOfSite(
  tx: Transaction,
  accountId: string,
  siteId: string,
): Promise<{ platform: MessengerPlatform; username: string }[]> {
  return tx
    .select({ platform: clientBots.platform, username: clientBots.username })
    .from(siteBots)
    .innerJoin(
      clientBots,
      and(eq(clientBots.accountId, siteBots.accountId), eq(clientBots.id, siteBots.clientBotId)),
    )
    .where(
      and(
        eq(siteBots.accountId, checkedId(accountId)),
        eq(siteBots.siteId, checkedId(siteId)),
        eq(clientBots.status, 'active'),
      ),
    )
    .orderBy(asc(clientBots.platform));
}

// ---------- Вебхук (без сессии) ----------

// Шаг 1 вебхука, в транзакции withoutAccount: аккаунт бота по указателю.
export async function findAccountOfBot(
  tx: Transaction,
  botId: string,
): Promise<string | undefined> {
  const [row] = await tx
    .select({ accountId: botWebhooks.accountId })
    .from(botWebhooks)
    .where(eq(botWebhooks.clientBotId, checkedId(botId)));
  return row?.accountId;
}

// Шаг 2 вебхука, под аккаунтом бота: хеш секрета и статус.
export async function readWebhookCheck(
  tx: Transaction,
  accountId: string,
  botId: string,
): Promise<{ webhookSecretHash: string; status: BotStatus } | undefined> {
  const [row] = await tx
    .select({ webhookSecretHash: clientBots.webhookSecretHash, status: clientBots.status })
    .from(clientBots)
    .where(ownBot(accountId, botId));
  return row;
}

function ownBot(accountId: string, botId: string) {
  return and(eq(clientBots.accountId, checkedId(accountId)), eq(clientBots.id, checkedId(botId)));
}

function sitesOf(links: { botId: string; siteId: string }[], botId: string): string[] {
  return links
    .filter((link) => link.botId === botId)
    .map((link) => link.siteId)
    .sort();
}

function toClientBot(row: BotRow, siteIds: string[]): ClientBot {
  return {
    id: row.id,
    platform: row.platform,
    username: row.username,
    status: row.status,
    welcomeText: row.welcomeText,
    siteIds,
    createdAt: row.createdAt.toISOString(),
  };
}
