import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq, inArray, sql } from 'drizzle-orm';
import { clientBotSchema, siteSchema, type ClientBot } from '@saas/shared';
import {
  accounts,
  botDeletions,
  conversations,
  conversationVisits,
  DatabaseError,
  messages,
  platformUpdates,
  visits,
  withAccount,
} from '../src/db/index.ts';
import { runUpdateJob } from '../src/modules/conversations/process-update.ts';
import { deleteOldUpdates } from '../src/modules/platforms/updates.ts';
import { deleteExpiredVisits } from '../src/modules/widget/visits.ts';
import { cabinetCall } from './helpers/bots-app.ts';
import { chatSetup, deliver, newVisit, type ChatSetup } from './helpers/chat-fixtures.ts';
import { newBotToken } from './helpers/fake-platform.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-033: удаление бота сразу стирает данные посетителей этого бота: исходные записи
// входящих сообщений (platform_updates), чаты, сообщения и визиты, привязанные к его чатам.
// Всё в одной транзакции с удалением бота. Telegram заменён заглушкой.

let database: ProductTestDatabase;
let opened: FastifyInstance[] = [];

beforeAll(async () => {
  database = await createProductTestDatabase();
}, 120_000);

afterAll(async () => {
  await database.close();
});

afterEach(async () => {
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

let codeCounter = 0;

// Код визита: 16 символов A-Z a-z 0-9, разный в каждом вызове.
function visitCode(): string {
  codeCounter += 1;
  return `Del${String(codeCounter).padStart(13, '0')}`;
}

// Второй бот того же аккаунта со своим сайтом, в том же приложении.
async function secondBot(s: ChatSetup): Promise<ChatSetup> {
  const token = newBotToken(s.runtime.platforms.telegram);
  const connected = await cabinetCall(s.app, 'POST', '/api/bots', s.owner, { token });
  expect(connected.statusCode, connected.body).toBe(201);
  const bot = clientBotSchema.parse(connected.json<{ bot: unknown }>().bot);
  const siteDomain = `second-${bot.id.slice(0, 8)}.ru`;
  const created = await cabinetCall(s.app, 'POST', '/api/sites', s.owner, { domain: siteDomain });
  const site = siteSchema.parse(created.json<{ site: unknown }>().site);
  await cabinetCall(s.app, 'PUT', `/api/bots/${bot.id}/sites`, s.owner, { siteIds: [site.id] });
  const secret = s.runtime.platforms.telegram.webhookOf(token)?.secret ?? '';
  return { ...s, bot, token, secret, siteId: site.id, siteDomain };
}

// Посетитель пришёл с визитом и написал боту: визит, /start, сообщение с контактом.
async function visitorWrites(database: ProductTestDatabase, s: ChatSetup, chatId: number) {
  const code = visitCode();
  const visitId = await newVisit(database, s, code);
  await deliver(s, { text: `/start v_${code}` }, chatId);
  await deliver(
    s,
    { contact: { phone_number: '+70000000000', first_name: 'Анна', user_id: chatId } },
    chatId,
  );
  return visitId;
}

// Всё, что осталось в базе от бота (суперпользователем, мимо RLS).
async function leftOfBot(bot: ClientBot) {
  const chats = await database.db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.clientBotId, bot.id));
  const chatIds = chats.map((chat) => chat.id);
  const updates = await database.db
    .select({ id: platformUpdates.id })
    .from(platformUpdates)
    .where(eq(platformUpdates.botId, bot.id));
  const chatMessages =
    chatIds.length === 0
      ? []
      : await database.db
          .select({ id: messages.id })
          .from(messages)
          .where(inArray(messages.conversationId, chatIds));
  const links =
    chatIds.length === 0
      ? []
      : await database.db
          .select({ visitId: conversationVisits.visitId })
          .from(conversationVisits)
          .where(inArray(conversationVisits.conversationId, chatIds));
  return {
    chats: chats.length,
    updates: updates.length,
    messages: chatMessages.length,
    links: links.length,
  };
}

async function visitExists(visitId: string): Promise<boolean> {
  const rows = await database.db
    .select({ id: visits.id })
    .from(visits)
    .where(eq(visits.id, visitId));
  return rows.length === 1;
}

function deleteBotCall(s: ChatSetup, botId: string = s.bot.id) {
  return cabinetCall(s.app, 'DELETE', `/api/bots/${botId}`, s.owner);
}

describe('удаление бота стирает данные посетителей сразу', () => {
  it('исходные записи, чаты, сообщения и визиты чатов бота удалены; второй бот и чужой аккаунт на месте', async () => {
    const a = await chatSetup(opened, database);
    const a2 = await secondBot(a);
    const b = await chatSetup(opened, database);
    const visitA1 = await visitorWrites(database, a, 501);
    const visitA1b = await visitorWrites(database, a, 502);
    // Визит, по которому никто не написал боту: к чатам не привязан, ждёт /start.
    const waitingVisit = await newVisit(database, a, visitCode());
    const visitA2 = await visitorWrites(database, a2, 601);
    const visitB = await visitorWrites(database, b, 701);
    const beforeA2 = await leftOfBot(a2.bot);
    const beforeB = await leftOfBot(b.bot);
    expect(await leftOfBot(a.bot)).toEqual({ chats: 2, updates: 4, messages: 6, links: 2 });

    const response = await deleteBotCall(a);

    expect(response.statusCode, response.body).toBe(204);
    expect(await leftOfBot(a.bot)).toEqual({ chats: 0, updates: 0, messages: 0, links: 0 });
    expect(await visitExists(visitA1)).toBe(false);
    expect(await visitExists(visitA1b)).toBe(false);
    expect(await visitExists(waitingVisit)).toBe(true);
    expect(await leftOfBot(a2.bot)).toEqual(beforeA2);
    expect(await visitExists(visitA2)).toBe(true);
    expect(await leftOfBot(b.bot)).toEqual(beforeB);
    expect(await visitExists(visitB)).toBe(true);
    // Отметка удаления после удаления бота не остаётся.
    expect(await database.db.select().from(botDeletions)).toEqual([]);
  });

  it('визит, привязанный и к чату другого бота аккаунта, остаётся (вместе с той привязкой)', async () => {
    const a = await chatSetup(opened, database);
    const a2 = await secondBot(a);
    const shared = await visitorWrites(database, a, 511);
    await visitorWrites(database, a2, 611);
    const [chatOfA2] = await database.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.clientBotId, a2.bot.id));
    await database.db.insert(conversationVisits).values({
      accountId: a.owner.accountId,
      conversationId: chatOfA2?.id ?? '',
      visitId: shared,
    });

    expect((await deleteBotCall(a)).statusCode).toBe(204);

    expect(await visitExists(shared)).toBe(true);
    const links = await database.db
      .select({ conversationId: conversationVisits.conversationId })
      .from(conversationVisits)
      .where(eq(conversationVisits.visitId, shared));
    expect(links).toEqual([{ conversationId: chatOfA2?.id }]);
  });

  it('чужой аккаунт не удаляет бота: 404, данные бота на месте', async () => {
    const a = await chatSetup(opened, database);
    const b = await chatSetup(opened, database);
    const visitA = await visitorWrites(database, a, 521);
    const before = await leftOfBot(a.bot);

    const response = await cabinetCall(b.app, 'DELETE', `/api/bots/${a.bot.id}`, b.owner);

    expect(response.statusCode).toBe(404);
    expect(await leftOfBot(a.bot)).toEqual(before);
    expect(await visitExists(visitA)).toBe(true);
  });

  it('событие в очереди, бот удалён до разбора: задача без ошибки, данных не появилось', async () => {
    const a = await chatSetup(opened, database);
    const before = a.runtime.queue.sent.length;
    const posted = await a.app.inject({
      method: 'POST',
      url: `/api/webhooks/telegram/${a.bot.id}`,
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': a.secret,
      },
      payload: JSON.stringify({
        update_id: 990_001,
        message: {
          message_id: 1,
          date: 1795693057,
          chat: { id: 531, type: 'private' },
          from: { id: 531, is_bot: false, first_name: 'Анна' },
          text: 'Здравствуйте',
        },
      }),
    });
    expect(posted.statusCode).toBe(200);
    const job = a.runtime.queue.sent[before];
    expect(job).toBeDefined();

    expect((await deleteBotCall(a)).statusCode).toBe(204);
    await runUpdateJob({ data: job?.data, retryCount: 0 }, a.deps);

    expect(await leftOfBot(a.bot)).toEqual({ chats: 0, updates: 0, messages: 0, links: 0 });
    expect(a.logs.lines.filter((line) => line.includes('"level":50'))).toEqual([]);
  });
});

describe('отключение, переподключение, удаление аккаунта', () => {
  it('отключение ничего не стирает, переподключение сохраняет чаты', async () => {
    const a = await chatSetup(opened, database);
    const visitA = await visitorWrites(database, a, 541);
    const before = await leftOfBot(a.bot);

    const disconnected = await cabinetCall(
      a.app,
      'POST',
      `/api/bots/${a.bot.id}/disconnect`,
      a.owner,
    );
    expect(disconnected.statusCode).toBe(200);
    expect(await leftOfBot(a.bot)).toEqual(before);
    expect(await visitExists(visitA)).toBe(true);

    const reconnected = await cabinetCall(a.app, 'POST', '/api/bots', a.owner, { token: a.token });
    expect(reconnected.statusCode, reconnected.body).toBe(201);
    expect(await leftOfBot(a.bot)).toEqual(before);
    expect(await visitExists(visitA)).toBe(true);
  });

  it('удаление аккаунта удаляет ботов, исходные записи, чаты и визиты', async () => {
    const a = await chatSetup(opened, database);
    const visitA = await visitorWrites(database, a, 551);

    await withAccount(a.owner.accountId, (tx) =>
      tx.delete(accounts).where(eq(accounts.id, a.owner.accountId)),
    );

    expect(await leftOfBot(a.bot)).toEqual({ chats: 0, updates: 0, messages: 0, links: 0 });
    expect(await visitExists(visitA)).toBe(false);
  });
});

describe('защита базы: стирать свежие данные можно только вместе с ботом', () => {
  // Отказ транзакции: ошибка базы, всё откатилось.
  async function rejected(work: Promise<unknown>): Promise<unknown> {
    return work.then(
      () => null,
      (error: unknown) => error,
    );
  }

  it('очистка по расписанию не удаляет исходную запись моложе 30 дней', async () => {
    const a = await chatSetup(opened, database);
    await visitorWrites(database, a, 561);
    const before = await leftOfBot(a.bot);

    const deleted = await withAccount(a.owner.accountId, (tx) =>
      deleteOldUpdates(tx, a.owner.accountId, 1000),
    );
    // Прямое удаление в обход условия функции: политика базы не пускает.
    const direct = await withAccount(a.owner.accountId, (tx) =>
      tx
        .delete(platformUpdates)
        .where(eq(platformUpdates.botId, a.bot.id))
        .returning({ id: platformUpdates.id }),
    );

    expect(deleted).toBe(0);
    expect(direct).toEqual([]);
    expect(await leftOfBot(a.bot)).toEqual(before);
  });

  it('отметка удаления без удаления бота: транзакция не фиксируется, ничего не стёрто', async () => {
    const a = await chatSetup(opened, database);
    const visitA = await visitorWrites(database, a, 571);
    const before = await leftOfBot(a.bot);

    const error = await rejected(
      withAccount(a.owner.accountId, async (tx) => {
        await tx
          .insert(botDeletions)
          .values({ accountId: a.owner.accountId, clientBotId: a.bot.id });
        // С отметкой свежий привязанный визит удаляется, но без удаления бота это откатится.
        const removed = await tx
          .delete(visits)
          .where(eq(visits.id, visitA))
          .returning({ id: visits.id });
        expect(removed).toEqual([{ id: visitA }]);
      }),
    );

    expect(error).toBeInstanceOf(DatabaseError);
    expect(error).toMatchObject({ code: '23514', constraint: 'bot_deletions_bot_deleted' });
    expect(await visitExists(visitA)).toBe(true);
    expect(await leftOfBot(a.bot)).toEqual(before);
    expect(await database.db.select().from(botDeletions)).toEqual([]);
  });

  it('смена аккаунта в транзакции после отметки не обходит проверку при фиксации', async () => {
    const a = await chatSetup(opened, database);
    const b = await chatSetup(opened, database);

    const error = await rejected(
      withAccount(a.owner.accountId, async (tx) => {
        await tx
          .insert(botDeletions)
          .values({ accountId: a.owner.accountId, clientBotId: a.bot.id });
        // Под аккаунтом B отметку аккаунта A не видно, но триггер проверяет под её аккаунтом.
        await tx.execute(sql`select set_config('app.account_id', ${b.owner.accountId}, true)`);
      }),
    );

    expect(error).toMatchObject({ code: '23514', constraint: 'bot_deletions_bot_deleted' });
    expect(await database.db.select().from(botDeletions)).toEqual([]);
  });

  it('отметку на бота чужого аккаунта поставить нельзя', async () => {
    const a = await chatSetup(opened, database);
    const b = await chatSetup(opened, database);

    const error = await rejected(
      withAccount(a.owner.accountId, (tx) =>
        tx.insert(botDeletions).values({ accountId: b.owner.accountId, clientBotId: b.bot.id }),
      ),
    );

    // 42501: строка не проходит политику аккаунта (WITH CHECK).
    expect(error).toBeInstanceOf(DatabaseError);
    expect(error).toMatchObject({ code: '42501' });
    expect(await database.db.select().from(botDeletions)).toEqual([]);
  });

  it('отметка не открывает удаление исходных записей и визитов без чатов бота', async () => {
    const a = await chatSetup(opened, database);
    await visitorWrites(database, a, 581);
    const waitingVisit = await newVisit(database, a, visitCode());
    const before = await leftOfBot(a.bot);

    const outcome = await rejected(
      withAccount(a.owner.accountId, async (tx) => {
        await tx
          .insert(botDeletions)
          .values({ accountId: a.owner.accountId, clientBotId: a.bot.id });
        const updates = await tx
          .delete(platformUpdates)
          .where(eq(platformUpdates.botId, a.bot.id))
          .returning({ id: platformUpdates.id });
        const waiting = await tx
          .delete(visits)
          .where(eq(visits.id, waitingVisit))
          .returning({ id: visits.id });
        const expired = await deleteExpiredVisits(tx, a.owner.accountId, 1000);
        expect({ updates, waiting, expired }).toEqual({ updates: [], waiting: [], expired: 0 });
      }),
    );

    // Транзакция с отметкой без удаления бота всё равно откатывается.
    expect(outcome).toBeInstanceOf(DatabaseError);
    expect(outcome).toMatchObject({ code: '23514', constraint: 'bot_deletions_bot_deleted' });
    expect(await leftOfBot(a.bot)).toEqual(before);
    expect(await visitExists(waitingVisit)).toBe(true);
  });
});
