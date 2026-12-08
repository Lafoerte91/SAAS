import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import { generateSiteKey } from '@saas/shared';
import {
  accounts,
  DatabaseError,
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
  runCleanup,
  startCleanupWorker,
  type CleanupCategory,
  type CleanupFailure,
  type CleanupLimits,
} from '../src/cleanup.ts';
import { listAccountIds } from '../src/modules/accounts/accounts.ts';
import { deleteStaleEmailTokens } from '../src/modules/auth/email-tokens.ts';
import { deleteExpiredSessions } from '../src/modules/auth/sessions.ts';
import { deleteOldUpdates } from '../src/modules/platforms/updates.ts';
import { deleteExpiredVisits } from '../src/modules/widget/visits.ts';
import { CLEANUP_QUEUE, CLEANUP_SCHEDULE, type JobHandler } from '../src/queue.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-027: фоновая очистка устаревших строк. У каждого модуля своя функция очистки,
// общий проход (src/cleanup.ts) вызывает их пачками.
//
// Границы времени (±1 с) проверяются внутри одной транзакции: now() в PostgreSQL это время
// начала транзакции, поэтому строки «за секунду до» и «через секунду после» сравниваются
// с одним и тем же моментом, и тест не зависит от скорости машины. Такие проверки
// откатываются: строки на границе через секунду стали бы устаревшими и сбили бы счёт
// в следующих тестах.

let database: ProductTestDatabase;

type Owner = { userId: string; accountId: string; siteId: string; chatId: string };
let ownerA: Owner;
let ownerB: Owner;

let counter = 0;
const nextNumber = () => {
  counter += 1;
  return counter;
};

// Аккаунт с владельцем, сайтом, ботом и чатом (строки кладёт суперпользователь).
async function newOwner(): Promise<Owner> {
  const n = nextNumber();
  const [user] = await database.db
    .insert(users)
    .values({ email: `clean${n}@example.test`, passwordHash: 'HASH' })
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
    .values({ id: siteId, accountId, domain: `clean${n}.ru`, siteKey: generateSiteKey() });
  await database.db.insert(clientBots).values({
    id: botId,
    accountId,
    platform: 'telegram',
    messengerBotId: String(1000 + n),
    username: 'clean_bot',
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
  return { userId, accountId, siteId, chatId };
}

// Смещение от now() транзакции в секундах: отрицательное — в прошлом.
const shifted = (seconds: number) => sql`now() + (${seconds}::integer * interval '1 second')`;

const HOUR = 60 * 60;
const DAY = 24 * HOUR;

function visitValues(owner: Owner, expiresInSeconds: number) {
  return {
    accountId: owner.accountId,
    siteId: owner.siteId,
    platform: 'telegram' as const,
    code: generateSiteKey().slice(0, 16),
    pageUrl: 'https://clean.ru/',
    expiresAt: shifted(expiresInSeconds),
  };
}

let updateCounter = 0;

function updateValues(owner: Owner, receivedSecondsAgo: number, state: 'done' | 'new' | 'error') {
  updateCounter += 1;
  return {
    accountId: owner.accountId,
    source: 'telegram' as const,
    botId: owner.chatId,
    updateId: updateCounter,
    payload: { update_id: updateCounter },
    receivedAt: shifted(-receivedSecondsAgo),
    processedAt: state === 'done' ? sql`now()` : null,
    error: state === 'error' ? 'processing_failed' : null,
  };
}

// Работа в транзакции, которая всегда откатывается.
class Rollback extends Error {}

async function inRolledBack(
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

const withoutAccountRolledBack = (work: (tx: Transaction) => Promise<void>) =>
  inRolledBack((w) => withoutAccount(w), work);
const withAccountRolledBack = (accountId: string, work: (tx: Transaction) => Promise<void>) =>
  inRolledBack((w) => withAccount(accountId, w), work);

const bigLimits: CleanupLimits = { batchSize: 1000, maxRowsPerPass: 100_000 };

// Удалить всё устаревшее, что оставили прошлые тесты: следующий тест считает только своё.
async function drain(): Promise<void> {
  await runCleanup(bigLimits);
}

beforeAll(async () => {
  database = await createProductTestDatabase();
  ownerA = await newOwner();
  ownerB = await newOwner();
});

afterAll(async () => {
  await database.close();
});

describe('функции очистки модулей: граница времени ±1 с', () => {
  it('сессии: истёкшая секунду назад удаляется, истекающая через секунду остаётся', async () => {
    await withoutAccountRolledBack(async (tx) => {
      await tx.insert(sessions).values([
        { idHash: `old-${randomUUID()}`, userId: ownerA.userId, expiresAt: shifted(-1) },
        { idHash: `new-${randomUUID()}`, userId: ownerA.userId, expiresAt: shifted(1) },
      ]);

      expect(await deleteExpiredSessions(tx, 100)).toBe(1);
      const left = await tx
        .select({ idHash: sessions.idHash })
        .from(sessions)
        .where(eq(sessions.userId, ownerA.userId));
      expect(left.map((row) => row.idHash.slice(0, 4))).toEqual(['new-']);
    });
  });

  it('ссылки из писем: использованные и истёкшие старше 7 дней удаляются, остальные остаются', async () => {
    await withoutAccountRolledBack(async (tx) => {
      const token = (name: string, fields: { usedAt?: SQL; expiresAt?: SQL }) => ({
        userId: ownerA.userId,
        kind: 'verify' as const,
        tokenHash: `${name}_${randomUUID()}`,
        expiresAt: shifted(DAY),
        ...fields,
      });
      await tx
        .insert(emailTokens)
        .values([
          token('used-old', { usedAt: shifted(-7 * DAY - 1), expiresAt: shifted(-6 * DAY) }),
          token('used-new', { usedAt: shifted(-7 * DAY + 1), expiresAt: shifted(-6 * DAY) }),
          token('expired-old', { expiresAt: shifted(-7 * DAY - 1) }),
          token('expired-new', { expiresAt: shifted(-7 * DAY + 1) }),
          token('live', {}),
        ]);

      expect(await deleteStaleEmailTokens(tx, 100)).toBe(2);
      const left = await tx
        .select({ tokenHash: emailTokens.tokenHash })
        .from(emailTokens)
        .where(eq(emailTokens.userId, ownerA.userId));
      expect(left.map((row) => row.tokenHash.split('_')[0]).sort()).toEqual([
        'expired-new',
        'live',
        'used-new',
      ]);
    });
  });

  it('визиты: истёкший секунду назад удаляется, свежий и привязанный к чату остаются', async () => {
    await withAccountRolledBack(ownerA.accountId, async (tx) => {
      const [expired, fresh, linked] = await tx
        .insert(visits)
        .values([visitValues(ownerA, -1), visitValues(ownerA, 1), visitValues(ownerA, -DAY)])
        .returning({ id: visits.id });
      await tx.insert(conversationVisits).values({
        accountId: ownerA.accountId,
        conversationId: ownerA.chatId,
        visitId: linked?.id ?? '',
      });

      expect(await deleteExpiredVisits(tx, ownerA.accountId, 100)).toBe(1);
      const left = await tx.select({ id: visits.id }).from(visits);
      expect(left.map((row) => row.id).sort()).toEqual([fresh?.id, linked?.id].sort());
      expect(left.map((row) => row.id)).not.toContain(expired?.id);
    });
  });

  it('сырые события: старше 30 дней удаляются (разобранные, новые, с ошибкой), моложе остаются', async () => {
    await withAccountRolledBack(ownerA.accountId, async (tx) => {
      const old = 30 * DAY + 1;
      const young = 30 * DAY - 1;
      await tx
        .insert(platformUpdates)
        .values([
          updateValues(ownerA, old, 'done'),
          updateValues(ownerA, old, 'new'),
          updateValues(ownerA, old, 'error'),
          updateValues(ownerA, young, 'done'),
          updateValues(ownerA, young, 'error'),
        ]);

      expect(await deleteOldUpdates(tx, ownerA.accountId, 100)).toBe(3);
      expect(await tx.select({ id: platformUpdates.id }).from(platformUpdates)).toHaveLength(2);
    });
  });

  it('предел пачки: за один вызов удаляется не больше limit строк', async () => {
    await withoutAccountRolledBack(async (tx) => {
      await tx.insert(sessions).values(
        Array.from({ length: 5 }, () => ({
          idHash: `batch-${randomUUID()}`,
          userId: ownerA.userId,
          expiresAt: shifted(-HOUR),
        })),
      );

      expect(await deleteExpiredSessions(tx, 2)).toBe(2);
      expect(await deleteExpiredSessions(tx, 2)).toBe(2);
      expect(await deleteExpiredSessions(tx, 2)).toBe(1);
      expect(await deleteExpiredSessions(tx, 2)).toBe(0);
    });
  });

  it('предел пачки у визитов: привязанные к чату не занимают место в пачке', async () => {
    await withAccountRolledBack(ownerA.accountId, async (tx) => {
      const linked = await tx
        .insert(visits)
        .values([visitValues(ownerA, -2 * DAY), visitValues(ownerA, -2 * DAY)])
        .returning({ id: visits.id });
      await tx.insert(conversationVisits).values(
        linked.map((row) => ({
          accountId: ownerA.accountId,
          conversationId: ownerA.chatId,
          visitId: row.id,
        })),
      );
      await tx.insert(visits).values([visitValues(ownerA, -DAY), visitValues(ownerA, -DAY)]);

      expect(await deleteExpiredVisits(tx, ownerA.accountId, 2)).toBe(2);
      expect(await deleteExpiredVisits(tx, ownerA.accountId, 2)).toBe(0);
    });
  });
});

describe('права в базе: обычный код не удаляет чужое и свежее (RLS)', () => {
  it('визиты: свежий, привязанный к чату и чужой истёкший не удаляются даже прямым DELETE', async () => {
    const [foreign] = await database.db
      .insert(visits)
      .values({ ...visitValues(ownerB, 0), expiresAt: sql`now() - interval '1 day'` })
      .returning({ id: visits.id });
    try {
      await withAccountRolledBack(ownerA.accountId, async (tx) => {
        const [fresh, linked] = await tx
          .insert(visits)
          .values([visitValues(ownerA, HOUR), visitValues(ownerA, -DAY)])
          .returning({ id: visits.id });
        await tx.insert(conversationVisits).values({
          accountId: ownerA.accountId,
          conversationId: ownerA.chatId,
          visitId: linked?.id ?? '',
        });
        const targets = [fresh?.id ?? '', linked?.id ?? '', foreign?.id ?? ''];

        const deleted = await tx
          .delete(visits)
          .where(inArray(visits.id, targets))
          .returning({ id: visits.id });

        expect(deleted).toEqual([]);
      });
      const deletedWithoutAccount = await withoutAccount((tx) =>
        tx.delete(visits).returning({ id: visits.id }),
      );
      expect(deletedWithoutAccount).toEqual([]);
      expect(
        await database.db
          .select()
          .from(visits)
          .where(eq(visits.id, foreign?.id ?? '')),
      ).toHaveLength(1);
    } finally {
      await database.db.delete(visits).where(eq(visits.id, foreign?.id ?? ''));
    }
  });

  it('сырые события: моложе 30 дней и чужие не удаляются прямым DELETE', async () => {
    const [foreign] = await database.db
      .insert(platformUpdates)
      .values(updateValues(ownerB, 40 * DAY, 'done'))
      .returning({ id: platformUpdates.id });
    try {
      await withAccountRolledBack(ownerA.accountId, async (tx) => {
        await tx.insert(platformUpdates).values(updateValues(ownerA, 29 * DAY, 'done'));

        const deleted = await tx.delete(platformUpdates).returning({ id: platformUpdates.id });

        expect(deleted).toEqual([]);
      });
      expect(
        await database.db
          .select()
          .from(platformUpdates)
          .where(eq(platformUpdates.id, foreign?.id ?? '')),
      ).toHaveLength(1);
    } finally {
      await database.db.delete(platformUpdates).where(eq(platformUpdates.id, foreign?.id ?? ''));
    }
  });
});

describe('общий проход очистки', () => {
  // Устаревшее и свежее во всех категориях у двух аккаунтов (суперпользователем).
  async function seed(): Promise<{ stale: number; freshVisitIds: string[] }> {
    await database.db.insert(sessions).values([
      {
        idHash: `s-${randomUUID()}`,
        userId: ownerA.userId,
        expiresAt: sql`now() - interval '1 hour'`,
      },
      {
        idHash: `s-${randomUUID()}`,
        userId: ownerB.userId,
        expiresAt: sql`now() + interval '1 hour'`,
      },
    ]);
    await database.db.insert(emailTokens).values([
      {
        userId: ownerA.userId,
        kind: 'reset',
        tokenHash: `t-${randomUUID()}`,
        expiresAt: sql`now() - interval '8 days'`,
      },
      {
        userId: ownerB.userId,
        kind: 'reset',
        tokenHash: `t-${randomUUID()}`,
        expiresAt: sql`now() + interval '1 hour'`,
      },
    ]);
    const visitRows = await database.db
      .insert(visits)
      .values([
        { ...visitValues(ownerA, 0), expiresAt: sql`now() - interval '1 hour'` },
        { ...visitValues(ownerB, 0), expiresAt: sql`now() - interval '1 hour'` },
        { ...visitValues(ownerB, 0), expiresAt: sql`now() + interval '1 hour'` },
      ])
      .returning({ id: visits.id });
    await database.db.insert(platformUpdates).values([
      { ...updateValues(ownerA, 0, 'done'), receivedAt: sql`now() - interval '31 days'` },
      { ...updateValues(ownerB, 0, 'new'), receivedAt: sql`now() - interval '31 days'` },
      { ...updateValues(ownerB, 0, 'done'), receivedAt: sql`now() - interval '1 day'` },
    ]);
    // Устаревшего: 1 сессия, 1 ссылка, 2 визита, 2 события.
    return { stale: 6, freshVisitIds: [visitRows[2]?.id ?? ''] };
  }

  async function freshLeft(): Promise<number> {
    const [row] = await database.db
      .execute<{ n: number }>(
        sql`
      select (select count(*) from sessions where expires_at > now())
           + (select count(*) from email_tokens where expires_at > now())
           + (select count(*) from visits where expires_at > now())
           + (select count(*) from platform_updates where received_at > now() - interval '30 days')
             as n`,
      )
      .then((result) => result.rows);
    return Number(row?.n);
  }

  it('аккаунты для очистки: все аккаунты с участниками', async () => {
    const ids = await withoutAccount((tx) => listAccountIds(tx));

    expect(ids).toEqual(expect.arrayContaining([ownerA.accountId, ownerB.accountId]));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('удаляет устаревшее во всех категориях у всех аккаунтов, свежее оставляет', async () => {
    await drain();
    const before = await freshLeft();
    await seed();

    const counts = await runCleanup(bigLimits);

    expect(counts).toEqual({ sessions: 1, emailTokens: 1, visits: 2, platformUpdates: 2 });
    expect(await freshLeft()).toBe(before + 4);
  });

  it('повторный запуск безвреден: ничего не удаляет', async () => {
    await drain();
    await seed();
    await runCleanup(bigLimits);
    const fresh = await freshLeft();

    const again = await runCleanup(bigLimits);

    expect(again).toEqual({ sessions: 0, emailTokens: 0, visits: 0, platformUpdates: 0 });
    expect(await freshLeft()).toBe(fresh);
  });

  it('предел на один проход: остаток удаляется следующими проходами', async () => {
    await drain();
    await database.db.insert(visits).values(
      Array.from({ length: 5 }, (_, i) => ({
        ...visitValues(i < 3 ? ownerA : ownerB, 0),
        expiresAt: sql`now() - interval '1 hour'`,
      })),
    );
    const limits: CleanupLimits = { batchSize: 2, maxRowsPerPass: 3 };

    const passes = [];
    for (let i = 0; i < 3; i += 1) {
      passes.push((await runCleanup(limits)).visits);
    }

    expect(passes).toEqual([3, 2, 0]);
  });

  it('два одновременных прохода безвредны: удалено ровно устаревшее, свежее цело', async () => {
    await drain();
    const before = await freshLeft();
    const { stale } = await seed();

    const [first, second] = await Promise.all([runCleanup(bigLimits), runCleanup(bigLimits)]);

    const total = [first, second]
      .flatMap((counts) => Object.values(counts))
      .reduce((sum, n) => sum + n, 0);
    expect(total).toBe(stale);
    expect(await freshLeft()).toBe(before + 4);
  });
});

describe('фоновая задача очистки', () => {
  type Registered = { name: string; handler: JobHandler };

  function fakeQueue() {
    const workers: Registered[] = [];
    const schedules: { name: string; cron: string }[] = [];
    return {
      workers,
      schedules,
      async work(name: string, handler: JobHandler) {
        workers.push({ name, handler });
      },
      async schedule(name: string, cron: string) {
        schedules.push({ name, cron });
      },
    };
  }

  it('подписывается на очередь очистки и ставит расписание раз в час', async () => {
    const queue = fakeQueue();

    await startCleanupWorker(queue, { log: { info: () => undefined, error: () => undefined } });

    expect(queue.workers.map((worker) => worker.name)).toEqual([CLEANUP_QUEUE]);
    expect(queue.schedules).toEqual([{ name: CLEANUP_QUEUE, cron: CLEANUP_SCHEDULE }]);
    expect(CLEANUP_SCHEDULE).toMatch(/^\d{1,2} \* \* \* \*$/);
  });

  it('задача чистит и пишет в журнал только числа удалённых строк', async () => {
    await drain();
    await seed2();
    const queue = fakeQueue();
    const logged: { fields: unknown; message: string }[] = [];

    await startCleanupWorker(queue, {
      log: {
        info: (fields, message) => logged.push({ fields, message }),
        error: (fields, message) => logged.push({ fields, message }),
      },
    });
    await queue.workers[0]?.handler({ data: {}, retryCount: 0 });

    expect(logged).toEqual([
      {
        fields: { sessions: 1, emailTokens: 0, visits: 0, platformUpdates: 0 },
        message: 'очистка устаревших данных',
      },
    ]);
  });

  // Круг 2: сбой одной категории не останавливает остальные и попадает в журнал.
  function failing(name: CleanupCategory['name'], error: unknown): CleanupCategory[] {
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

  async function staleVisit(): Promise<void> {
    await database.db
      .insert(visits)
      .values({ ...visitValues(ownerA, 0), expiresAt: sql`now() - interval '1 hour'` });
  }

  it('сбой одной категории не останавливает остальные и попадает в журнал', async () => {
    await drain();
    await seed2();
    await staleVisit();
    const errors: { fields: CleanupFailure; message: string }[] = [];
    const log = {
      error: (fields: CleanupFailure, message: string) => errors.push({ fields, message }),
    };

    const counts = await runCleanup(
      bigLimits,
      log,
      failing('emailTokens', new Error('текст посетителя anna@example.test')),
    );

    expect(counts).toEqual({ sessions: 1, emailTokens: 0, visits: 1, platformUpdates: 0 });
    expect(errors).toEqual([
      { fields: { category: 'emailTokens', errorName: 'Error' }, message: 'очистка: ошибка' },
    ]);
    expect(JSON.stringify(errors)).not.toContain('anna@example.test');
  });

  it('сбой первой категории и ошибка базы: код SQLSTATE в журнале, остальные идут', async () => {
    await drain();
    await staleVisit();
    const errors: CleanupFailure[] = [];
    const failure = new DatabaseError({ code: '57014', constraint: undefined, table: 'sessions' });

    const counts = await runCleanup(
      bigLimits,
      { error: (fields) => errors.push(fields) },
      failing('sessions', failure),
    );

    expect(counts.visits).toBe(1);
    expect(errors).toEqual([{ category: 'sessions', errorName: 'DatabaseError', code: '57014' }]);
  });

  async function seed2(): Promise<void> {
    await database.db.insert(sessions).values({
      idHash: `w-${randomUUID()}`,
      userId: ownerA.userId,
      expiresAt: sql`now() - interval '1 hour'`,
    });
  }
});
