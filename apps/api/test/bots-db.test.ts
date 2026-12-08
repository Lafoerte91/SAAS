import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { generateSiteKey } from '@saas/shared';
import {
  accounts,
  botWebhooks,
  clientBots,
  conversations,
  conversationVisits,
  DatabaseError,
  messages,
  platformUpdates,
  siteBots,
  sites,
  visits,
  withAccount,
  withoutAccount,
} from '../src/db/index.ts';
import { findAccountOfBot } from '../src/modules/bots/client-bots.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-024: таблицы ботов и чатов на уровне базы. RLS: другой аккаунт не видит и не меняет
// ботов, привязки, чаты, визиты чатов, сообщения и сырые события. Указатель вебхуков без
// аккаунта отдаёт только номер аккаунта бота.

let database: ProductTestDatabase;
const accountA = randomUUID();
const accountB = randomUUID();
const siteOfA = randomUUID();
const siteOfB = randomUUID();
const botOfB = randomUUID();
const chatOfB = randomUUID();
const visitOfB = randomUUID();

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (rejected: unknown) => rejected,
  );
}

const botRow = (id: string, accountId: string, messengerBotId: string) => ({
  id,
  accountId,
  platform: 'telegram' as const,
  messengerBotId,
  username: 'shop_bot',
  tokenEncrypted: 'v1.x.y.z',
  webhookSecretHash: 'h',
  status: 'active' as const,
  welcomeText: 'Привет',
});

beforeAll(async () => {
  database = await createProductTestDatabase();
  // Строки кладёт суперпользователь: он обходит RLS.
  await database.db.insert(accounts).values([
    { id: accountA, name: 'A' },
    { id: accountB, name: 'B' },
  ]);
  await database.db.insert(sites).values([
    { id: siteOfA, accountId: accountA, domain: 'a.ru', siteKey: generateSiteKey() },
    { id: siteOfB, accountId: accountB, domain: 'b.ru', siteKey: generateSiteKey() },
  ]);
  await database.db.insert(clientBots).values(botRow(botOfB, accountB, '100'));
  await database.db.insert(botWebhooks).values({ clientBotId: botOfB, accountId: accountB });
  await database.db
    .insert(siteBots)
    .values({ accountId: accountB, siteId: siteOfB, platform: 'telegram', clientBotId: botOfB });
  await database.db.insert(conversations).values({
    id: chatOfB,
    accountId: accountB,
    clientBotId: botOfB,
    platform: 'telegram',
    messengerUserId: '5',
  });
  await database.db.insert(visits).values({
    id: visitOfB,
    accountId: accountB,
    siteId: siteOfB,
    platform: 'telegram',
    code: 'B'.repeat(16),
    pageUrl: 'https://b.ru/',
    expiresAt: new Date(Date.now() + 60_000),
  });
  await database.db
    .insert(conversationVisits)
    .values({ accountId: accountB, conversationId: chatOfB, visitId: visitOfB });
  await database.db.insert(messages).values({
    accountId: accountB,
    conversationId: chatOfB,
    direction: 'in',
    type: 'text',
    text: 'тайна B',
  });
  await database.db.insert(platformUpdates).values({
    accountId: accountB,
    source: 'telegram',
    botId: botOfB,
    updateId: 1,
    payload: { update_id: 1 },
  });
});

afterAll(async () => {
  await database.close();
});

describe('боты и чаты: изоляция аккаунтов (RLS)', () => {
  it('аккаунт A не видит ничего из таблиц B', async () => {
    const seen = await withAccount(accountA, async (tx) => ({
      bots: await tx.select().from(clientBots),
      links: await tx.select().from(siteBots),
      chats: await tx.select().from(conversations),
      chatVisits: await tx.select().from(conversationVisits),
      messages: await tx.select().from(messages),
      updates: await tx.select().from(platformUpdates),
    }));

    expect(seen).toEqual({
      bots: [],
      links: [],
      chats: [],
      chatVisits: [],
      messages: [],
      updates: [],
    });
  });

  it('без аккаунта (withoutAccount) таблицы клиента пусты', async () => {
    const seen = await withoutAccount(async (tx) => ({
      bots: await tx.select().from(clientBots),
      messages: await tx.select().from(messages),
      updates: await tx.select().from(platformUpdates),
    }));

    expect(seen).toEqual({ bots: [], messages: [], updates: [] });
  });

  it('аккаунт A не меняет и не удаляет строки B', async () => {
    const changed = await withAccount(accountA, async (tx) => ({
      status: await tx
        .update(clientBots)
        .set({ status: 'disconnected' })
        .where(eq(clientBots.id, botOfB))
        .returning({ id: clientBots.id }),
      deleted: await tx
        .delete(clientBots)
        .where(eq(clientBots.id, botOfB))
        .returning({ id: clientBots.id }),
      links: await tx
        .delete(siteBots)
        .where(eq(siteBots.clientBotId, botOfB))
        .returning({ id: siteBots.siteId }),
      processed: await tx
        .update(platformUpdates)
        .set({ processedAt: new Date() })
        .where(eq(platformUpdates.botId, botOfB))
        .returning({ id: platformUpdates.id }),
    }));

    expect(changed).toEqual({ status: [], deleted: [], links: [], processed: [] });
    const [row] = await database.db.select().from(clientBots).where(eq(clientBots.id, botOfB));
    expect(row?.status).toBe('active');
  });

  it('аккаунт A не пишет строки с аккаунтом B (WITH CHECK)', async () => {
    const attempts = [
      withAccount(accountA, (tx) =>
        tx.insert(messages).values({
          accountId: accountB,
          conversationId: chatOfB,
          direction: 'out',
          type: 'text',
          text: 'подлог',
        }),
      ),
      withAccount(accountA, (tx) =>
        tx.insert(clientBots).values(botRow(randomUUID(), accountB, '200')),
      ),
      withAccount(accountA, (tx) =>
        tx.insert(platformUpdates).values({
          accountId: accountB,
          source: 'telegram',
          botId: botOfB,
          updateId: 2,
          payload: {},
        }),
      ),
    ];
    for (const attempt of attempts) {
      const error = await rejectionOf(attempt);
      expect(error).toBeInstanceOf(DatabaseError);
      expect(error instanceof DatabaseError ? error.code : undefined).toBe('42501');
    }
  });

  it('привязка к боту чужого аккаунта невозможна: ссылка проверяет аккаунт', async () => {
    const error = await rejectionOf(
      withAccount(accountA, (tx) =>
        tx.insert(siteBots).values({
          accountId: accountA,
          siteId: siteOfA,
          platform: 'telegram',
          clientBotId: botOfB,
        }),
      ),
    );

    expect(error).toBeInstanceOf(DatabaseError);
    expect(error instanceof DatabaseError ? error.code : undefined).toBe('23503');
  });

  it('визит чужого аккаунта к своему чату не привязать: ссылка проверяет аккаунт', async () => {
    const botOfA = randomUUID();
    const chatOfA = randomUUID();
    await database.db.insert(clientBots).values(botRow(botOfA, accountA, '300'));
    await database.db.insert(conversations).values({
      id: chatOfA,
      accountId: accountA,
      clientBotId: botOfA,
      platform: 'telegram',
      messengerUserId: '6',
    });

    const error = await rejectionOf(
      withAccount(accountA, (tx) =>
        tx
          .insert(conversationVisits)
          .values({ accountId: accountA, conversationId: chatOfA, visitId: visitOfB }),
      ),
    );

    expect(error).toBeInstanceOf(DatabaseError);
    expect(error instanceof DatabaseError ? error.code : undefined).toBe('23503');
  });

  it('один бот мессенджера во всём сервисе: второй аккаунт получает 23505', async () => {
    const error = await rejectionOf(
      withAccount(accountA, (tx) =>
        tx.insert(clientBots).values(botRow(randomUUID(), accountA, '100')),
      ),
    );

    expect(error).toBeInstanceOf(DatabaseError);
    expect(error instanceof DatabaseError ? error.constraint : undefined).toBe(
      'client_bots_platform_bot_unique',
    );
  });

  it('повтор события (источник, бот, номер): 23505', async () => {
    const error = await rejectionOf(
      withAccount(accountB, (tx) =>
        tx.insert(platformUpdates).values({
          accountId: accountB,
          source: 'telegram',
          botId: botOfB,
          updateId: 1,
          payload: {},
        }),
      ),
    );

    expect(error instanceof DatabaseError ? error.constraint : undefined).toBe(
      'platform_updates_update_unique',
    );
  });

  it('указатель вебхуков без аккаунта: только номер аккаунта бота; запись UPDATE/DELETE запрещены', async () => {
    expect(await withoutAccount((tx) => findAccountOfBot(tx, botOfB))).toBe(accountB);
    expect(await withoutAccount((tx) => findAccountOfBot(tx, randomUUID()))).toBeUndefined();

    const error = await rejectionOf(
      withoutAccount((tx) => tx.delete(botWebhooks).where(eq(botWebhooks.clientBotId, botOfB))),
    );
    expect(error instanceof DatabaseError ? error.code : undefined).toBe('42501');
  });
});
