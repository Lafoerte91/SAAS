import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { clientBotSchema, siteSchema, type ClientBot } from '@saas/shared';
import {
  botDeletions,
  clientBots,
  conversations,
  conversationVisits,
  messages,
  platformUpdates,
  siteBots,
  visits,
  withAccount,
} from '../src/db/index.ts';
import { deleteOldUpdates } from '../src/modules/platforms/updates.ts';
import { deleteExpiredVisits } from '../src/modules/widget/visits.ts';
import { cabinetCall, newMemberOf } from './helpers/bots-app.ts';
import { chatSetup, deliver, newVisit, type ChatSetup } from './helpers/chat-fixtures.ts';
import { newBotToken } from './helpers/fake-platform.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// tester, TASK-033: удаление бота сразу стирает данные посетителей. Сверх тестов developer:
// сравнение данных соседей до строки, откат при сбое на каждом шаге, права saas_app на
// отметку и визиты, отметка одного бота при удалении другого, CHECK client_bot_id,
// очистка по расписанию после удаления, повторное подключение того же токена.
// Telegram заменён заглушкой, сбои шагов подставляются триггерами базы (суперпользователем).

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

function visitCode(): string {
  codeCounter += 1;
  return `T33${String(codeCounter).padStart(13, '0')}`;
}

async function secondBot(s: ChatSetup): Promise<ChatSetup> {
  const token = newBotToken(s.runtime.platforms.telegram);
  const connected = await cabinetCall(s.app, 'POST', '/api/bots', s.owner, { token });
  expect(connected.statusCode, connected.body).toBe(201);
  const bot = clientBotSchema.parse(connected.json<{ bot: unknown }>().bot);
  const siteDomain = `t33-${bot.id.slice(0, 8)}.ru`;
  const created = await cabinetCall(s.app, 'POST', '/api/sites', s.owner, { domain: siteDomain });
  const site = siteSchema.parse(created.json<{ site: unknown }>().site);
  await cabinetCall(s.app, 'PUT', `/api/bots/${bot.id}/sites`, s.owner, { siteIds: [site.id] });
  const secret = s.runtime.platforms.telegram.webhookOf(token)?.secret ?? '';
  return { ...s, bot, token, secret, siteId: site.id, siteDomain };
}

async function visitorWrites(s: ChatSetup, chatId: number): Promise<string> {
  const code = visitCode();
  const visitId = await newVisit(database, s, code);
  await deliver(s, { text: `/start v_${code}` }, chatId);
  await deliver(s, { text: 'Мой телефон +70000000000, адрес ул. Ленина 1' }, chatId);
  await deliver(s, { location: { latitude: 55.75, longitude: 37.61 } }, chatId);
  return visitId;
}

// Все строки бота во всех затронутых таблицах (суперпользователем, мимо RLS), по порядку.
async function rowsOfBot(bot: ClientBot) {
  const chats = await database.db
    .select()
    .from(conversations)
    .where(eq(conversations.clientBotId, bot.id))
    .orderBy(asc(conversations.id));
  const chatIds = chats.map((chat) => chat.id);
  const updates = await database.db
    .select()
    .from(platformUpdates)
    .where(eq(platformUpdates.botId, bot.id))
    .orderBy(asc(platformUpdates.id));
  const chatMessages =
    chatIds.length === 0
      ? []
      : await database.db
          .select()
          .from(messages)
          .where(inArray(messages.conversationId, chatIds))
          .orderBy(asc(messages.id));
  const links =
    chatIds.length === 0
      ? []
      : await database.db
          .select()
          .from(conversationVisits)
          .where(inArray(conversationVisits.conversationId, chatIds))
          .orderBy(asc(conversationVisits.visitId));
  const visitIds = links.map((link) => link.visitId);
  const linkedVisits =
    visitIds.length === 0
      ? []
      : await database.db
          .select()
          .from(visits)
          .where(inArray(visits.id, visitIds))
          .orderBy(asc(visits.id));
  const sites = await database.db.select().from(siteBots).where(eq(siteBots.clientBotId, bot.id));
  const botRow = await database.db.select().from(clientBots).where(eq(clientBots.id, bot.id));
  return { botRow, chats, updates, chatMessages, links, linkedVisits, sites };
}

function isEmpty(rows: Awaited<ReturnType<typeof rowsOfBot>>) {
  return Object.values(rows).every((list) => list.length === 0);
}

async function marks() {
  return database.db.select().from(botDeletions);
}

function deleteBotCall(s: ChatSetup, botId: string = s.bot.id) {
  return cabinetCall(s.app, 'DELETE', `/api/bots/${botId}`, s.owner);
}

async function rejected(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => null,
    (error: unknown) => error,
  );
}

// Код ошибки PostgreSQL: DatabaseError приложения или ошибка драйвера (в том числе в cause).
function pgCode(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  if ('code' in error && typeof error.code === 'string') {
    return error.code;
  }
  if ('cause' in error) {
    return pgCode(error.cause);
  }
  return undefined;
}

describe('tester-task-033: после удаления бота от него ничего нет, соседи целы до строки', () => {
  it('всё бота удалено, второй бот аккаунта и бот чужого аккаунта не изменились ни в одной строке', async () => {
    const a = await chatSetup(opened, database);
    const a2 = await secondBot(a);
    const b = await chatSetup(opened, database);
    await visitorWrites(a, 3301);
    await visitorWrites(a, 3302);
    await visitorWrites(a2, 3303);
    await visitorWrites(b, 3304);
    const beforeA = await rowsOfBot(a.bot);
    expect(beforeA.updates.length).toBe(6);
    expect(beforeA.linkedVisits.length).toBe(2);
    const beforeA2 = await rowsOfBot(a2.bot);
    const beforeB = await rowsOfBot(b.bot);

    const response = await deleteBotCall(a);

    expect(response.statusCode, response.body).toBe(204);
    expect(isEmpty(await rowsOfBot(a.bot))).toBe(true);
    const goneVisits = await database.db
      .select()
      .from(visits)
      .where(
        inArray(
          visits.id,
          beforeA.linkedVisits.map((visit) => visit.id),
        ),
      );
    expect(goneVisits).toEqual([]);
    expect(await rowsOfBot(a2.bot)).toEqual(beforeA2);
    expect(await rowsOfBot(b.bot)).toEqual(beforeB);
    expect(await marks()).toEqual([]);
  });

  it('свежие события в том числе необработанные и с ошибкой разбора удалены', async () => {
    const a = await chatSetup(opened, database);
    await visitorWrites(a, 3311);
    // Событие пришло, но не разобрано (задача в очереди), и событие с ошибкой разбора.
    await a.app.inject({
      method: 'POST',
      url: `/api/webhooks/telegram/${a.bot.id}`,
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': a.secret,
      },
      payload: JSON.stringify({
        update_id: 993_301,
        message: {
          message_id: 7,
          date: 1795693057,
          chat: { id: 3311, type: 'private' },
          from: { id: 3311, is_bot: false, first_name: 'Анна' },
          text: 'не разобрано',
        },
      }),
    });
    await database.db
      .update(platformUpdates)
      .set({ error: 'parse_failed' })
      .where(eq(platformUpdates.updateId, 993_301));
    expect((await rowsOfBot(a.bot)).updates.some((row) => row.processedAt === null)).toBe(true);

    expect((await deleteBotCall(a)).statusCode).toBe(204);

    expect((await rowsOfBot(a.bot)).updates).toEqual([]);
  });

  it('бот без чатов и событий удаляется, лишнего не трогает', async () => {
    const a = await chatSetup(opened, database);
    const waiting = await newVisit(database, a, visitCode());

    expect((await deleteBotCall(a)).statusCode).toBe(204);

    expect(isEmpty(await rowsOfBot(a.bot))).toBe(true);
    expect(await database.db.select().from(visits).where(eq(visits.id, waiting))).toHaveLength(1);
  });

  it('повторное удаление: 404, ничего не меняется', async () => {
    const a = await chatSetup(opened, database);
    const a2 = await secondBot(a);
    await visitorWrites(a2, 3321);
    expect((await deleteBotCall(a)).statusCode).toBe(204);
    const beforeA2 = await rowsOfBot(a2.bot);

    const again = await deleteBotCall(a);

    expect(again.statusCode).toBe(404);
    expect(await rowsOfBot(a2.bot)).toEqual(beforeA2);
  });

  it('чужой бот и несуществующий номер: 404, ничего не удалено, отметки нет', async () => {
    const a = await chatSetup(opened, database);
    const b = await chatSetup(opened, database);
    await visitorWrites(a, 3331);
    const before = await rowsOfBot(a.bot);

    const foreign = await deleteBotCall(b, a.bot.id);
    const missing = await deleteBotCall(b, '00000000-0000-4000-8000-000000000000');
    const garbage = await deleteBotCall(b, 'не-номер');

    expect(foreign.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect([400, 404]).toContain(garbage.statusCode);
    expect(await rowsOfBot(a.bot)).toEqual(before);
    expect(await marks()).toEqual([]);
  });

  it('сотрудник (member) не удаляет бота: 403, данные на месте', async () => {
    const a = await chatSetup(opened, database);
    await visitorWrites(a, 3341);
    const member = await newMemberOf(database, a.owner);
    const before = await rowsOfBot(a.bot);

    const response = await cabinetCall(a.app, 'DELETE', `/api/bots/${a.bot.id}`, member);

    expect(response.statusCode).toBe(403);
    expect(await rowsOfBot(a.bot)).toEqual(before);
  });
});

describe('tester-task-033: сбой посреди удаления откатывает всё', () => {
  // Сбой на шаге: триггер BEFORE DELETE бросает ошибку для строк этого бота.
  async function failOn(table: string, condition: string, run: () => Promise<void>) {
    await database.client.exec(`
      create or replace function tester033_fail() returns trigger language plpgsql as $$
      begin
        if ${condition} then raise exception 'tester033 сбой'; end if;
        return old;
      end $$;
      create trigger tester033_fail before delete on ${table}
        for each row execute function tester033_fail();
    `);
    try {
      await run();
    } finally {
      await database.client.exec(`
        drop trigger tester033_fail on ${table};
        drop function tester033_fail();
      `);
    }
  }

  it.each([
    ['удаление визитов', 'visits', 'old.account_id = $ACCOUNT'],
    ['удаление строки бота', 'client_bots', 'old.id = $BOT'],
    ['каскад событий', 'platform_updates', 'old.client_bot_id = $BOT'],
    ['каскад сообщений', 'messages', 'old.account_id = $ACCOUNT'],
    ['каскад привязок визитов', 'conversation_visits', 'old.account_id = $ACCOUNT'],
  ])('сбой на шаге «%s»: ответ 500, всё на месте, отметки нет', async (_l, table, template) => {
    const a = await chatSetup(opened, database);
    await visitorWrites(a, 3351);
    const before = await rowsOfBot(a.bot);
    const condition = template
      .replace('$ACCOUNT', `'${a.owner.accountId}'::uuid`)
      .replace('$BOT', `'${a.bot.id}'::uuid`);

    let status = 0;
    await failOn(table, condition, async () => {
      status = (await deleteBotCall(a)).statusCode;
    });

    expect(status).toBe(500);
    expect(await rowsOfBot(a.bot)).toEqual(before);
    expect(await marks()).toEqual([]);

    // После снятия сбоя удаление проходит.
    expect((await deleteBotCall(a)).statusCode).toBe(204);
    expect(isEmpty(await rowsOfBot(a.bot))).toBe(true);
  });
});

describe('tester-task-033: права saas_app на отметку и визиты', () => {
  it('без отметки свежий визит чата бота не удаляется ни напрямую, ни очисткой', async () => {
    const a = await chatSetup(opened, database);
    const visitId = await visitorWrites(a, 3361);

    const removed = await withAccount(a.owner.accountId, (tx) =>
      tx.delete(visits).where(eq(visits.id, visitId)).returning({ id: visits.id }),
    );
    const expired = await withAccount(a.owner.accountId, (tx) =>
      deleteExpiredVisits(tx, a.owner.accountId, 1000),
    );

    expect(removed).toEqual([]);
    expect(expired).toBe(0);
    expect(await database.db.select().from(visits).where(eq(visits.id, visitId))).toHaveLength(1);
  });

  it.each([
    ['UPDATE', 'update'],
    ['DELETE', 'delete'],
  ] as const)('отметку нельзя %s даже своей транзакцией: 42501', async (_l, action) => {
    const a = await chatSetup(opened, database);
    const a2 = await secondBot(a);

    const error = await rejected(
      withAccount(a.owner.accountId, async (tx) => {
        await tx
          .insert(botDeletions)
          .values({ accountId: a.owner.accountId, clientBotId: a.bot.id });
        if (action === 'update') {
          await tx
            .update(botDeletions)
            .set({ clientBotId: a2.bot.id })
            .where(eq(botDeletions.clientBotId, a.bot.id));
        } else {
          await tx.delete(botDeletions).where(eq(botDeletions.clientBotId, a.bot.id));
        }
      }),
    );

    expect(pgCode(error)).toBe('42501');
    expect(await marks()).toEqual([]);
  });

  it('SET CONSTRAINTS ALL IMMEDIATE после отметки: транзакция откатывается, визит цел', async () => {
    const a = await chatSetup(opened, database);
    const visitId = await visitorWrites(a, 3371);

    const error = await rejected(
      withAccount(a.owner.accountId, async (tx) => {
        await tx
          .insert(botDeletions)
          .values({ accountId: a.owner.accountId, clientBotId: a.bot.id });
        await tx.delete(visits).where(eq(visits.id, visitId));
        await tx.execute(sql`set constraints all immediate`);
      }),
    );

    expect(pgCode(error)).toBe('23514');
    expect(await database.db.select().from(visits).where(eq(visits.id, visitId))).toHaveLength(1);
    expect(await marks()).toEqual([]);
  });

  it('SET CONSTRAINTS bot_deletions_bot_deleted DEFERRED повторно не обходит проверку', async () => {
    const a = await chatSetup(opened, database);
    const visitId = await visitorWrites(a, 3372);

    const error = await rejected(
      withAccount(a.owner.accountId, async (tx) => {
        await tx.execute(sql`set constraints all deferred`);
        await tx
          .insert(botDeletions)
          .values({ accountId: a.owner.accountId, clientBotId: a.bot.id });
        await tx.delete(visits).where(eq(visits.id, visitId));
      }),
    );

    expect(pgCode(error)).toBe('23514');
    expect(await database.db.select().from(visits).where(eq(visits.id, visitId))).toHaveLength(1);
  });

  it('отметка бота A и удаление бота A2 того же аккаунта: визит A не стирается, всё откатывается', async () => {
    const a = await chatSetup(opened, database);
    const a2 = await secondBot(a);
    const visitA = await visitorWrites(a, 3381);
    const beforeA = await rowsOfBot(a.bot);
    const beforeA2 = await rowsOfBot(a2.bot);

    const error = await rejected(
      withAccount(a.owner.accountId, async (tx) => {
        await tx
          .insert(botDeletions)
          .values({ accountId: a.owner.accountId, clientBotId: a.bot.id });
        await tx.delete(visits).where(eq(visits.id, visitA));
        await tx.delete(clientBots).where(eq(clientBots.id, a2.bot.id));
      }),
    );

    expect(pgCode(error)).toBe('23514');
    expect(await rowsOfBot(a.bot)).toEqual(beforeA);
    expect(await rowsOfBot(a2.bot)).toEqual(beforeA2);
  });

  it('отметка бота A не открывает удаление свежего визита чата бота A2', async () => {
    const a = await chatSetup(opened, database);
    const a2 = await secondBot(a);
    const visitA2 = await visitorWrites(a2, 3391);

    const outcome = await rejected(
      withAccount(a.owner.accountId, async (tx) => {
        await tx
          .insert(botDeletions)
          .values({ accountId: a.owner.accountId, clientBotId: a.bot.id });
        const removed = await tx
          .delete(visits)
          .where(eq(visits.id, visitA2))
          .returning({ id: visits.id });
        expect(removed).toEqual([]);
        await tx.delete(clientBots).where(eq(clientBots.id, a.bot.id));
      }),
    );

    expect(outcome).toBeNull();
    expect(await database.db.select().from(visits).where(eq(visits.id, visitA2))).toHaveLength(1);
  });

  it('отметка на чужого бота при своём аккаунте в отметке: внешний ключ не пускает', async () => {
    const a = await chatSetup(opened, database);
    const b = await chatSetup(opened, database);

    const error = await rejected(
      withAccount(a.owner.accountId, (tx) =>
        tx.insert(botDeletions).values({ accountId: a.owner.accountId, clientBotId: b.bot.id }),
      ),
    );

    expect(pgCode(error)).toBe('23503');
    expect(await marks()).toEqual([]);
  });
});

describe('tester-task-033: проверка client_bot_id', () => {
  async function insertUpdate(values: Partial<typeof platformUpdates.$inferInsert>) {
    return rejected(
      database.db.insert(platformUpdates).values({
        accountId: values.accountId ?? '',
        source: values.source ?? 'telegram',
        botId: values.botId ?? '',
        updateId: values.updateId ?? Math.floor(Math.random() * 1e9),
        payload: { test: true },
        ...values,
      }),
    );
  }

  it('client_bot_id не равен bot_id: 23514', async () => {
    const a = await chatSetup(opened, database);
    const a2 = await secondBot(a);

    const error = await insertUpdate({
      accountId: a.owner.accountId,
      botId: a.bot.id,
      clientBotId: a2.bot.id,
    });

    expect(pgCode(error)).toBe('23514');
  });

  it.each(['bitrix24', 'amocrm'] as const)(
    'источник %s со ссылкой на бота клиента: 23514',
    async (source) => {
      const a = await chatSetup(opened, database);

      const error = await insertUpdate({
        accountId: a.owner.accountId,
        source,
        botId: a.bot.id,
        clientBotId: a.bot.id,
      });

      expect(pgCode(error)).toBe('23514');
    },
  );

  it('ссылка на несуществующего бота: 23503', async () => {
    const a = await chatSetup(opened, database);
    const ghost = '00000000-0000-4000-8000-0000000000aa';

    const error = await insertUpdate({
      accountId: a.owner.accountId,
      botId: ghost,
      clientBotId: ghost,
    });

    expect(pgCode(error)).toBe('23503');
  });

  it('событие CRM без ссылки вставляется ролью приложения и переживает удаление бота', async () => {
    const a = await chatSetup(opened, database);
    const crmConnection = '00000000-0000-4000-8000-0000000000cc';

    await withAccount(a.owner.accountId, (tx) =>
      tx.insert(platformUpdates).values({
        accountId: a.owner.accountId,
        source: 'bitrix24',
        botId: crmConnection,
        updateId: 1,
        payload: { event: 'ONIMCONNECTORMESSAGEADD' },
      }),
    );
    expect((await deleteBotCall(a)).statusCode).toBe(204);

    const left = await database.db
      .select()
      .from(platformUpdates)
      .where(eq(platformUpdates.botId, crmConnection));
    expect(left).toHaveLength(1);
    expect(left[0]?.clientBotId).toBeNull();
  });
});

describe('tester-task-033: очистка по расписанию и повторное подключение', () => {
  it('после удаления бота очистка не трогает свежие события и визиты второго бота', async () => {
    const a = await chatSetup(opened, database);
    const a2 = await secondBot(a);
    await visitorWrites(a, 3401);
    await visitorWrites(a2, 3402);
    const waiting = await newVisit(database, a2, visitCode());
    expect((await deleteBotCall(a)).statusCode).toBe(204);
    const beforeA2 = await rowsOfBot(a2.bot);

    const cleaned = await withAccount(a.owner.accountId, async (tx) => ({
      updates: await deleteOldUpdates(tx, a.owner.accountId, 1000),
      visits: await deleteExpiredVisits(tx, a.owner.accountId, 1000),
    }));

    expect(cleaned).toEqual({ updates: 0, visits: 0 });
    expect(await rowsOfBot(a2.bot)).toEqual(beforeA2);
    expect(await database.db.select().from(visits).where(eq(visits.id, waiting))).toHaveLength(1);
  });

  it('событие старше 30 дней второго бота очистка удаляет, свежее оставляет', async () => {
    const a = await chatSetup(opened, database);
    await visitorWrites(a, 3411);
    const [oldest] = (await rowsOfBot(a.bot)).updates;
    await database.db
      .update(platformUpdates)
      .set({ receivedAt: new Date(Date.now() - 31 * 86_400_000) })
      .where(eq(platformUpdates.id, oldest?.id ?? ''));

    const deleted = await withAccount(a.owner.accountId, (tx) =>
      deleteOldUpdates(tx, a.owner.accountId, 1000),
    );

    expect(deleted).toBe(1);
    expect((await rowsOfBot(a.bot)).updates).toHaveLength(2);
  });

  it('тот же токен после удаления подключается заново, старых чатов и событий нет, новые пишутся', async () => {
    const a = await chatSetup(opened, database);
    await visitorWrites(a, 3421);
    expect((await deleteBotCall(a)).statusCode).toBe(204);

    const reconnected = await cabinetCall(a.app, 'POST', '/api/bots', a.owner, { token: a.token });

    expect(reconnected.statusCode, reconnected.body).toBe(201);
    const bot = clientBotSchema.parse(reconnected.json<{ bot: unknown }>().bot);
    const fresh = await rowsOfBot(bot);
    expect(fresh.chats).toEqual([]);
    expect(fresh.updates).toEqual([]);
    expect(isEmpty(await rowsOfBot(a.bot)) || bot.id === a.bot.id).toBe(true);

    await cabinetCall(a.app, 'PUT', `/api/bots/${bot.id}/sites`, a.owner, { siteIds: [a.siteId] });
    const secret = a.runtime.platforms.telegram.webhookOf(a.token)?.secret ?? '';
    await deliver({ ...a, bot, secret }, { text: 'снова здравствуйте' }, 3421);
    const after = await rowsOfBot(bot);
    expect(after.chats).toHaveLength(1);
    expect(after.updates).toHaveLength(1);
    expect(after.updates[0]?.clientBotId).toBe(bot.id);
  });
});
