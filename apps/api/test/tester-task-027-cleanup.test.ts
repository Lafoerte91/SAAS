import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { generateSiteKey } from '@saas/shared';
import {
  accounts,
  clientBots,
  conversations,
  conversationVisits,
  emailTokens,
  memberships,
  platformUpdates,
  sessions,
  sites,
  userAccounts,
  users,
  visits,
  withAccount,
  withoutAccount,
  type Transaction,
} from '../src/db/index.ts';
import {
  cleanupCategories,
  defaultCleanupLimits,
  runCleanup,
  startCleanupWorker,
  type CleanupCategory,
  type CleanupFailure,
  type CleanupLimits,
} from '../src/cleanup.ts';
import { deleteExpiredSessions } from '../src/modules/auth/sessions.ts';
import type { JobHandler } from '../src/queue.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// tester TASK-027: очистка устаревших строк и права saas_app на удаление.
// Строки кладёт суперпользователь (database.db), удаляет путь приложения (saas_app под RLS).

let database: ProductTestDatabase;

type Owner = { userId: string; accountId: string; siteId: string; botId: string; chatId: string };
let ownerA: Owner;
let ownerB: Owner;

let counter = 0;

async function newOwner(): Promise<Owner> {
  counter += 1;
  const n = counter;
  const [user] = await database.db
    .insert(users)
    .values({ email: `t27-${n}@example.test`, passwordHash: 'HASH' })
    .returning({ id: users.id });
  const userId = user?.id ?? '';
  const accountId = randomUUID();
  const siteId = randomUUID();
  const botId = randomUUID();
  const chatId = randomUUID();
  await database.db.insert(accounts).values({ id: accountId, name: 'А' });
  await database.db.insert(memberships).values({ accountId, userId, role: 'owner' });
  await database.db.insert(userAccounts).values({ userId, accountId });
  await database.db
    .insert(sites)
    .values({ id: siteId, accountId, domain: `t27-${n}.ru`, siteKey: generateSiteKey() });
  await database.db.insert(clientBots).values({
    id: botId,
    accountId,
    platform: 'telegram',
    messengerBotId: String(700_000 + n),
    username: 't27_bot',
    tokenEncrypted: 'v1.x.y.z',
    webhookSecretHash: 'h',
    status: 'active',
    welcomeText: 'Привет',
  });
  await database.db.insert(conversations).values({
    id: chatId,
    accountId,
    clientBotId: botId,
    platform: 'telegram',
    messengerUserId: String(n),
  });
  return { userId, accountId, siteId, botId, chatId };
}

async function newChat(owner: Owner, messengerUserId: string): Promise<string> {
  const id = randomUUID();
  await database.db.insert(conversations).values({
    id,
    accountId: owner.accountId,
    clientBotId: owner.botId,
    platform: 'telegram',
    messengerUserId,
  });
  return id;
}

const HOUR = 60 * 60;
const DAY = 24 * HOUR;

// Смещение от now() транзакции в секундах: отрицательное — в прошлом.
const shifted = (seconds: number) => sql`now() + (${seconds}::integer * interval '1 second')`;

function visitRow(owner: Owner, expiresInSeconds: number) {
  return {
    accountId: owner.accountId,
    siteId: owner.siteId,
    platform: 'telegram' as const,
    code: generateSiteKey().slice(0, 16),
    pageUrl: 'https://t27.ru/',
    expiresAt: shifted(expiresInSeconds),
  };
}

let updateCounter = 0;
function updateRow(owner: Owner, receivedSecondsAgo: number, state: 'done' | 'new' | 'error') {
  updateCounter += 1;
  return {
    accountId: owner.accountId,
    source: 'telegram' as const,
    botId: owner.botId,
    updateId: updateCounter,
    payload: { update_id: updateCounter },
    receivedAt: shifted(-receivedSecondsAgo),
    processedAt: state === 'done' ? sql`now()` : null,
    error: state === 'error' ? 'processing_failed' : null,
  };
}

async function insertVisits(rows: ReturnType<typeof visitRow>[]): Promise<string[]> {
  const inserted = await database.db.insert(visits).values(rows).returning({ id: visits.id });
  return inserted.map((row) => row.id);
}

async function link(owner: Owner, chatId: string, visitId: string): Promise<void> {
  await database.db
    .insert(conversationVisits)
    .values({ accountId: owner.accountId, conversationId: chatId, visitId });
}

async function existingVisits(ids: string[]): Promise<string[]> {
  if (ids.length === 0) {
    return [];
  }
  const rows = await database.db
    .select({ id: visits.id })
    .from(visits)
    .where(inArray(visits.id, ids));
  return rows.map((row) => row.id).sort();
}

async function existingUpdates(ids: string[]): Promise<string[]> {
  const rows = await database.db
    .select({ id: platformUpdates.id })
    .from(platformUpdates)
    .where(inArray(platformUpdates.id, ids));
  return rows.map((row) => row.id).sort();
}

// Транзакция приложения, которая всегда откатывается.
class Rollback extends Error {}

async function rolledBack(
  run: (work: (tx: Transaction) => Promise<void>) => Promise<void>,
  work: (tx: Transaction) => Promise<void>,
): Promise<void> {
  const outcome = await run(async (tx) => {
    await work(tx);
    throw new Rollback();
  }).then(
    () => null,
    (rejected: unknown) => rejected,
  );
  expect(outcome).toBeInstanceOf(Rollback);
}

const bigLimits: CleanupLimits = { batchSize: 1000, maxRowsPerPass: 1_000_000 };

beforeAll(async () => {
  database = await createProductTestDatabase();
  ownerA = await newOwner();
  ownerB = await newOwner();
}, 120_000);

afterAll(async () => {
  await database.close();
});

// Каждый тест начинает с чистого счёта: всё устаревшее прошлых тестов удалено.
beforeEach(async () => {
  await runCleanup(bigLimits);
});

describe('права в базе: прямой DELETE под saas_app', () => {
  it('визиты: свежий, истёкший с чатом и чужой истёкший — 0 строк; истёкший без чата удаляется', async () => {
    const [fresh = '', linked = '', expired = ''] = await insertVisits([
      visitRow(ownerA, HOUR),
      visitRow(ownerA, -DAY),
      visitRow(ownerA, -DAY),
    ]);
    const [foreign = ''] = await insertVisits([visitRow(ownerB, -DAY)]);
    await link(ownerA, ownerA.chatId, linked);

    const protectedRows = await withAccount(ownerA.accountId, (tx) =>
      tx
        .delete(visits)
        .where(inArray(visits.id, [fresh, linked, foreign]))
        .returning({ id: visits.id }),
    );
    expect(protectedRows).toEqual([]);

    const allAtOnce = await withAccount(ownerA.accountId, (tx) =>
      tx.delete(visits).returning({ id: visits.id }),
    );
    expect(allAtOnce.map((row) => row.id)).toEqual([expired]);
    expect(await existingVisits([fresh, linked, foreign, expired])).toEqual(
      [fresh, linked, foreign].sort(),
    );
  });

  it('визиты вне withAccount: 0 строк, даже истёкший без чата', async () => {
    const [expired = ''] = await insertVisits([visitRow(ownerA, -DAY)]);

    const deleted = await withoutAccount((tx) => tx.delete(visits).returning({ id: visits.id }));

    expect(deleted).toEqual([]);
    expect(await existingVisits([expired])).toEqual([expired]);
  });

  it('события: моложе 30 дней и чужое старое — 0 строк; своё старше 30 дней удаляется', async () => {
    const rows = await database.db
      .insert(platformUpdates)
      .values([
        updateRow(ownerA, 29 * DAY, 'done'),
        updateRow(ownerA, 30 * DAY - 60, 'error'),
        updateRow(ownerB, 40 * DAY, 'done'),
        updateRow(ownerA, 31 * DAY, 'new'),
      ])
      .returning({ id: platformUpdates.id });
    const [young = '', almost = '', foreign = '', old = ''] = rows.map((row) => row.id);

    const protectedRows = await withAccount(ownerA.accountId, (tx) =>
      tx
        .delete(platformUpdates)
        .where(inArray(platformUpdates.id, [young, almost, foreign]))
        .returning({ id: platformUpdates.id }),
    );
    expect(protectedRows).toEqual([]);

    const allAtOnce = await withAccount(ownerA.accountId, (tx) =>
      tx.delete(platformUpdates).returning({ id: platformUpdates.id }),
    );
    expect(allAtOnce.map((row) => row.id)).toEqual([old]);
    expect(await existingUpdates([young, almost, foreign, old])).toEqual(
      [young, almost, foreign].sort(),
    );
  });

  it('события вне withAccount: 0 строк', async () => {
    const [row] = await database.db
      .insert(platformUpdates)
      .values(updateRow(ownerA, 60 * DAY, 'done'))
      .returning({ id: platformUpdates.id });

    const deleted = await withoutAccount((tx) =>
      tx.delete(platformUpdates).returning({ id: platformUpdates.id }),
    );

    expect(deleted).toEqual([]);
    expect(await existingUpdates([row?.id ?? ''])).toEqual([row?.id]);
  });

  it('UPDATE не прибавилось: срок визита и время события saas_app изменить не может', async () => {
    const [visit = ''] = await insertVisits([visitRow(ownerA, HOUR)]);
    const [update] = await database.db
      .insert(platformUpdates)
      .values(updateRow(ownerA, DAY, 'done'))
      .returning({ id: platformUpdates.id });

    await expect(
      withAccount(ownerA.accountId, (tx) =>
        tx
          .update(visits)
          .set({ expiresAt: sql`now() - interval '1 day'` })
          .where(eq(visits.id, visit)),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      withAccount(ownerA.accountId, (tx) =>
        tx
          .update(platformUpdates)
          .set({ receivedAt: sql`now() - interval '60 days'` })
          .where(eq(platformUpdates.id, update?.id ?? '')),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    // Привязку визита к чату приложение удалить не может: «отвязать и удалить» не выйдет.
    await expect(
      withAccount(ownerA.accountId, (tx) => tx.delete(conversationVisits)),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('INSERT не прибавилось: чужой аккаунт в строке визита и события не проходит', async () => {
    await expect(
      withAccount(ownerA.accountId, (tx) => tx.insert(visits).values(visitRow(ownerB, -DAY))),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      withAccount(ownerA.accountId, (tx) =>
        tx.insert(platformUpdates).values(updateRow(ownerB, 60 * DAY, 'done')),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('права saas_app на таблицы очистки: DELETE есть, UPDATE на таблицу, TRUNCATE и прочего нет', async () => {
    const check = async (table: string, privilege: string) => {
      const result = await database.db.execute<{ has: boolean }>(
        sql`select has_table_privilege('saas_app', ${`public.${table}`}, ${privilege}) as has`,
      );
      return result.rows[0]?.has;
    };
    for (const table of ['visits', 'platform_updates']) {
      expect(await check(table, 'DELETE')).toBe(true);
      expect(await check(table, 'UPDATE')).toBe(false);
      expect(await check(table, 'TRUNCATE')).toBe(false);
      expect(await check(table, 'REFERENCES')).toBe(false);
      expect(await check(table, 'TRIGGER')).toBe(false);
    }
    expect(await check('conversation_visits', 'DELETE')).toBe(false);
    expect(await check('conversations', 'DELETE')).toBe(false);
  });
});

describe('очистка: границы и состояния', () => {
  it('сессии: истекла секунду назад — удаляется; истекает ровно сейчас и через секунду — остаётся', async () => {
    await rolledBack(
      (w) => withoutAccount(w),
      async (tx) => {
        const prefix = `edge-${randomUUID()}`;
        await tx.insert(sessions).values([
          { idHash: `${prefix}-past`, userId: ownerA.userId, expiresAt: shifted(-1) },
          { idHash: `${prefix}-now`, userId: ownerA.userId, expiresAt: sql`now()` },
          { idHash: `${prefix}-future`, userId: ownerA.userId, expiresAt: shifted(1) },
        ]);

        expect(await deleteExpiredSessions(tx, 100)).toBe(1);
        const left = await tx
          .select({ idHash: sessions.idHash })
          .from(sessions)
          .where(eq(sessions.userId, ownerA.userId));
        expect(left.map((row) => row.idHash.replace(`${prefix}-`, '')).sort()).toEqual([
          'future',
          'now',
        ]);
      },
    );
  });

  it('ссылки из писем: использованные и истёкшие 8 дней назад удаляются, 6 дней и свежая остаются', async () => {
    const tag = randomUUID();
    const token = (name: string, usedSecondsAgo: number | null, expiresIn: number) => ({
      userId: ownerA.userId,
      kind: 'reset' as const,
      tokenHash: `${name}_${tag}`,
      usedAt: usedSecondsAgo === null ? null : shifted(-usedSecondsAgo),
      expiresAt: shifted(expiresIn),
    });
    await database.db.insert(emailTokens).values([
      token('used6', 6 * DAY, -5 * DAY),
      token('used8', 8 * DAY, -7 * DAY + HOUR),
      token('expired6', null, -6 * DAY),
      token('expired8', null, -8 * DAY),
      token('fresh', null, HOUR),
      // Использована 8 дней назад, хотя по сроку ещё жива: использованная тоже удаляется.
      token('used8live', 8 * DAY, HOUR),
    ]);

    const counts = await runCleanup(bigLimits);

    expect(counts.emailTokens).toBe(3);
    const left = await database.db
      .select({ tokenHash: emailTokens.tokenHash })
      .from(emailTokens)
      .where(eq(emailTokens.userId, ownerA.userId));
    expect(
      left
        .map((row) => row.tokenHash)
        .filter((hash) => hash.endsWith(tag))
        .map((hash) => hash.split('_')[0])
        .sort(),
    ).toEqual(['expired6', 'fresh', 'used6']);
  });

  it('события 29 и 31 день: старые удаляются в любом состоянии, молодые остаются', async () => {
    const rows = await database.db
      .insert(platformUpdates)
      .values([
        updateRow(ownerA, 29 * DAY, 'done'),
        updateRow(ownerA, 29 * DAY, 'new'),
        updateRow(ownerA, 29 * DAY, 'error'),
        updateRow(ownerA, 31 * DAY, 'done'),
        updateRow(ownerA, 31 * DAY, 'new'),
        updateRow(ownerA, 31 * DAY, 'error'),
      ])
      .returning({ id: platformUpdates.id });
    const ids = rows.map((row) => row.id);

    const counts = await runCleanup(bigLimits);

    expect(counts.platformUpdates).toBe(3);
    expect(await existingUpdates(ids)).toEqual(ids.slice(0, 3).sort());
  });

  it('визит, привязанный к двум чатам, остаётся навсегда', async () => {
    const secondChat = await newChat(ownerA, `two-${randomUUID()}`);
    const [visit = ''] = await insertVisits([visitRow(ownerA, -365 * DAY)]);
    await link(ownerA, ownerA.chatId, visit);
    await link(ownerA, secondChat, visit);

    await runCleanup(bigLimits);
    await runCleanup(bigLimits);

    expect(await existingVisits([visit])).toEqual([visit]);
  });

  it('визит после удаления его чата: отвязан и истёк — удаляется; не истёк — остаётся', async () => {
    const chat = await newChat(ownerA, `gone-${randomUUID()}`);
    const [expired = '', fresh = ''] = await insertVisits([
      visitRow(ownerA, -DAY),
      visitRow(ownerA, DAY),
    ]);
    await link(ownerA, chat, expired);
    await link(ownerA, chat, fresh);
    await runCleanup(bigLimits);
    expect(await existingVisits([expired, fresh])).toEqual([expired, fresh].sort());

    await database.db.delete(conversations).where(eq(conversations.id, chat));
    const counts = await runCleanup(bigLimits);

    expect(counts.visits).toBe(1);
    expect(await existingVisits([expired, fresh])).toEqual([fresh]);
  });

  it('визит привязан к одному из двух чатов, второй удалён: остаётся', async () => {
    const keep = await newChat(ownerA, `keep-${randomUUID()}`);
    const gone = await newChat(ownerA, `drop-${randomUUID()}`);
    const [visit = ''] = await insertVisits([visitRow(ownerA, -DAY)]);
    await link(ownerA, keep, visit);
    await link(ownerA, gone, visit);

    await database.db.delete(conversations).where(eq(conversations.id, gone));
    await runCleanup(bigLimits);

    expect(await existingVisits([visit])).toEqual([visit]);
  });
});

describe('очистка: пачки, предел прохода, много аккаунтов', () => {
  it('2500 устаревших сессий: несколько пачек по 1000, итог 2500, свежие целы', async () => {
    const prefix = `bulk-${randomUUID()}`;
    await database.db.insert(sessions).values(
      Array.from({ length: 2500 }, (_, i) => ({
        idHash: `${prefix}-${i}`,
        userId: ownerB.userId,
        expiresAt: sql`now() - interval '1 hour'`,
      })),
    );
    await database.db.insert(sessions).values({
      idHash: `${prefix}-live`,
      userId: ownerB.userId,
      expiresAt: sql`now() + interval '1 hour'`,
    });
    const queriesBefore = database.queries.length;

    const counts = await runCleanup(defaultCleanupLimits);

    expect(counts.sessions).toBe(2500);
    const sessionDeletes = database.queries
      .slice(queriesBefore)
      .filter((query) => /^delete from "sessions"/i.test(query.sql));
    expect(sessionDeletes).toHaveLength(3);
    const left = await database.db
      .select({ idHash: sessions.idHash })
      .from(sessions)
      .where(eq(sessions.userId, ownerB.userId));
    expect(left.map((row) => row.idHash).filter((id) => id.startsWith(prefix))).toEqual([
      `${prefix}-live`,
    ]);
  });

  it('больше предела прохода: остаток уходит следующим проходам, счёт сходится', async () => {
    const prefix = `rest-${randomUUID()}`;
    await database.db.insert(sessions).values(
      Array.from({ length: 600 }, (_, i) => ({
        idHash: `${prefix}-${i}`,
        userId: ownerA.userId,
        expiresAt: sql`now() - interval '1 day'`,
      })),
    );
    const limits: CleanupLimits = { batchSize: 100, maxRowsPerPass: 250 };

    const passes: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      passes.push((await runCleanup(limits)).sessions);
    }

    expect(passes).toEqual([250, 250, 100, 0]);
  });

  it('аккаунт без строк: проход без ошибок, соседние аккаунты чистятся', async () => {
    const empty = await newOwner();
    await database.db.delete(conversations).where(eq(conversations.id, empty.chatId));
    const [stale = ''] = await insertVisits([visitRow(ownerB, -HOUR)]);
    const errors: CleanupFailure[] = [];

    const counts = await runCleanup(bigLimits, { error: (fields) => errors.push(fields) });

    expect(errors).toEqual([]);
    expect(counts).toEqual({ sessions: 0, emailTokens: 0, visits: 1, platformUpdates: 0 });
    expect(await existingVisits([stale])).toEqual([]);
  });

  it('много аккаунтов: у каждого удалено своё устаревшее, свежее и привязанное цело', async () => {
    const owners: Owner[] = [];
    for (let i = 0; i < 12; i += 1) {
      owners.push(await newOwner());
    }
    const keep: string[] = [];
    for (const owner of owners) {
      const [, , fresh = '', linked = ''] = await insertVisits([
        visitRow(owner, -HOUR),
        visitRow(owner, -DAY),
        visitRow(owner, HOUR),
        visitRow(owner, -DAY),
      ]);
      await link(owner, owner.chatId, linked);
      keep.push(fresh, linked);
      await database.db
        .insert(platformUpdates)
        .values([updateRow(owner, 31 * DAY, 'done'), updateRow(owner, DAY, 'done')]);
    }

    const counts = await runCleanup(bigLimits);

    expect(counts.visits).toBe(24);
    expect(counts.platformUpdates).toBe(12);
    expect(await existingVisits(keep)).toEqual([...keep].sort());
  });

  it('много аккаунтов и общий предел прохода: остаток доходит следующими проходами', async () => {
    const owners: Owner[] = [];
    for (let i = 0; i < 6; i += 1) {
      owners.push(await newOwner());
    }
    for (const owner of owners) {
      await insertVisits([visitRow(owner, -HOUR), visitRow(owner, -HOUR), visitRow(owner, -HOUR)]);
    }
    const limits: CleanupLimits = { batchSize: 2, maxRowsPerPass: 7 };

    const passes: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      passes.push((await runCleanup(limits)).visits);
    }

    expect(passes).toEqual([7, 7, 4, 0]);
  });
});

describe('сбой категории', () => {
  function failingAt(name: CleanupCategory['name'], error: unknown): CleanupCategory[] {
    return cleanupCategories.map((category) =>
      category.name === name
        ? {
            name,
            run: async () => {
              throw error;
            },
          }
        : category,
    );
  }

  it('сбой последней категории (события): остальные удалены, в журнале только имя и тип', async () => {
    const [stale = ''] = await insertVisits([visitRow(ownerA, -HOUR)]);
    await database.db.insert(sessions).values({
      idHash: `fail-${randomUUID()}`,
      userId: ownerA.userId,
      expiresAt: sql`now() - interval '1 hour'`,
    });
    const logged: { fields: CleanupFailure; message: string }[] = [];
    const secret = 'anna@example.test +79990001122 «текст посетителя»';
    const failure = new TypeError(secret);

    const counts = await runCleanup(
      bigLimits,
      { error: (fields, message) => logged.push({ fields, message }) },
      failingAt('platformUpdates', failure),
    );

    expect(counts).toEqual({ sessions: 1, emailTokens: 0, visits: 1, platformUpdates: 0 });
    expect(await existingVisits([stale])).toEqual([]);
    expect(logged).toEqual([
      {
        fields: { category: 'platformUpdates', errorName: 'TypeError' },
        message: 'очистка: ошибка',
      },
    ]);
    const text = JSON.stringify(logged);
    expect(text).not.toContain('anna');
    expect(text).not.toContain('7999');
    expect(text).not.toContain('посетителя');
  });

  it('брошено не Error (строка с данными): тип unknown, текста нет', async () => {
    const logged: CleanupFailure[] = [];

    await runCleanup(
      bigLimits,
      { error: (fields) => logged.push(fields) },
      failingAt('visits', 'visit https://t27.ru/?phone=79990001122'),
    );

    expect(logged).toEqual([{ category: 'visits', errorName: 'unknown' }]);
    expect(JSON.stringify(logged)).not.toContain('7999');
  });

  it('все категории упали: проход не бросает, в журнале четыре записи, счёт нулевой', async () => {
    const logged: CleanupFailure[] = [];
    const all: CleanupCategory[] = cleanupCategories.map((category) => ({
      name: category.name,
      run: async () => {
        throw new Error('x');
      },
    }));

    const counts = await runCleanup(bigLimits, { error: (fields) => logged.push(fields) }, all);

    expect(counts).toEqual({ sessions: 0, emailTokens: 0, visits: 0, platformUpdates: 0 });
    expect(logged.map((entry) => entry.category)).toEqual([
      'sessions',
      'emailTokens',
      'visits',
      'platformUpdates',
    ]);
  });

  it('фоновая задача: обработчик не бросает и пишет итог, даже если нечего удалять', async () => {
    let handler: JobHandler | undefined;
    const infos: unknown[] = [];
    const errors: unknown[] = [];
    await startCleanupWorker(
      {
        async work(_name: string, registered: JobHandler) {
          handler = registered;
        },
        async schedule() {
          return undefined;
        },
      },
      { log: { info: (fields) => infos.push(fields), error: (fields) => errors.push(fields) } },
    );

    await expect(handler?.({ data: {}, retryCount: 0 })).resolves.toBeUndefined();

    expect(infos).toEqual([{ sessions: 0, emailTokens: 0, visits: 0, platformUpdates: 0 }]);
    expect(errors).toEqual([]);
  });
});
