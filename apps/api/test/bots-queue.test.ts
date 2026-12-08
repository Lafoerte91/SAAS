import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgBoss, fromPglite } from 'pg-boss';
import { eq } from 'drizzle-orm';
import { clientBotSchema } from '@saas/shared';
import { conversations, messages } from '../src/db/index.ts';
import { createQueue, type ServerQueue } from '../src/db/queue.ts';
import { startUpdateWorker } from '../src/modules/conversations/process-update.ts';
import {
  CLEANUP_QUEUE,
  CLEANUP_SCHEDULE,
  PLATFORM_UPDATES_QUEUE,
  PLATFORM_UPDATES_RETRY_LIMIT,
  REPLY_MESSAGES_QUEUE,
  REPLY_MESSAGES_RETRY_LIMIT,
} from '../src/queue.ts';
import { botsApp, cabinetCall, newOwner } from './helpers/bots-app.ts';
import { FakeTelegram, newBotToken } from './helpers/fake-platform.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';
import { TokenCipher } from '../src/token-cipher.ts';
import { testCipherKey } from './helpers/fake-platform.ts';

// TASK-024: настоящая очередь pg-boss (на PGlite, как в queue-pgboss.test.ts) между вебхуком
// и фоновым разбором: событие из вебхука доходит до таблицы сообщений.

let database: ProductTestDatabase;
let boss: PgBoss;
let queue: ServerQueue;
const backgroundErrors: unknown[] = [];

beforeAll(async () => {
  database = await createProductTestDatabase();
  boss = new PgBoss({ backend: 'pglite', db: fromPglite(database.client) });
  boss.on('error', (error) => backgroundErrors.push(error));
  await boss.start();
  queue = await createQueue(boss);
}, 120_000);

afterAll(async () => {
  await boss.stop({ timeout: 5_000 });
  await database.close();
});

describe('очередь разбора событий', () => {
  it('очередь создана с повтором до 5 раз', async () => {
    const created = await boss.getQueue(PLATFORM_UPDATES_QUEUE);

    expect(created?.retryLimit).toBe(PLATFORM_UPDATES_RETRY_LIMIT);
  });

  // TASK-025: очередь отправки ответов менеджера.
  it('очередь ответов создана с повтором до 2 раз', async () => {
    const created = await boss.getQueue(REPLY_MESSAGES_QUEUE);

    expect(created?.retryLimit).toBe(REPLY_MESSAGES_RETRY_LIMIT);
  });

  // TASK-027: очистка. exclusive: в очереди не больше одной задачи, ждущей или идущей,
  // поэтому два прохода очистки одновременно не идут.
  it('очередь очистки создана с политикой exclusive, без повторов', async () => {
    const created = await boss.getQueue(CLEANUP_QUEUE);

    expect(created?.policy).toBe('exclusive');
    expect(created?.retryLimit).toBe(0);
  });

  it('очистка: вторая задача, пока первая ждёт, не ставится', async () => {
    const first = await boss.send(CLEANUP_QUEUE, {});
    const second = await boss.send(CLEANUP_QUEUE, {});

    expect(first).toEqual(expect.any(String));
    expect(second).toBeNull();
    await boss.deleteJob(CLEANUP_QUEUE, String(first));
  });

  it('расписание очистки записывается в pg-boss; повторный вызов не добавляет второе', async () => {
    await queue.schedule(CLEANUP_QUEUE, CLEANUP_SCHEDULE);
    await queue.schedule(CLEANUP_QUEUE, CLEANUP_SCHEDULE);

    const schedules = await boss.getSchedules(CLEANUP_QUEUE);

    expect(schedules.map((schedule) => [schedule.name, schedule.cron])).toEqual([
      [CLEANUP_QUEUE, CLEANUP_SCHEDULE],
    ]);
  });

  it('событие из вебхука через pg-boss доходит до чата и сообщения', async () => {
    const telegram = new FakeTelegram();
    const cipher = new TokenCipher(testCipherKey);
    const runtime = {
      cipher,
      publicUrl: 'https://api.example.test',
      platforms: { telegram },
      queue,
    };
    const app = botsApp(runtime);
    await startUpdateWorker(queue, { platforms: { telegram }, cipher, log: app.log });
    try {
      const owner = await newOwner(database);
      const token = newBotToken(telegram);
      const connected = await cabinetCall(app, 'POST', '/api/bots', owner, { token });
      const bot = clientBotSchema.parse(connected.json<{ bot: unknown }>().bot);

      const response = await app.inject({
        method: 'POST',
        url: `/api/webhooks/telegram/${bot.id}`,
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': telegram.webhookOf(token)?.secret ?? '',
        },
        payload: JSON.stringify({
          update_id: 1,
          message: {
            message_id: 1,
            date: 1,
            chat: { id: 31, type: 'private' },
            from: { id: 31, is_bot: false, first_name: 'А' },
            text: 'через очередь',
          },
        }),
      });
      expect(response.statusCode).toBe(200);

      await expect
        .poll(
          async () => {
            const [chat] = await database.db
              .select()
              .from(conversations)
              .where(eq(conversations.clientBotId, bot.id));
            if (chat === undefined) {
              return [];
            }
            const rows = await database.db
              .select()
              .from(messages)
              .where(eq(messages.conversationId, chat.id));
            return rows.map((row) => row.text);
          },
          { timeout: 20_000, interval: 250 },
        )
        .toEqual(['через очередь']);

      // В задаче только номера (Т-12): ни текста, ни токена.
      const jobs = await boss.findJobs(PLATFORM_UPDATES_QUEUE);
      expect(jobs).toHaveLength(1);
      expect(Object.keys(jobs[0]?.data ?? {}).sort()).toEqual(['accountId', 'platformUpdateId']);
      expect(JSON.stringify(jobs[0]?.data)).not.toContain('через очередь');
    } finally {
      await app.close();
    }
  });

  it('фоновые циклы pg-boss не сообщили об ошибках', () => {
    expect(backgroundErrors).toEqual([]);
  });
});
