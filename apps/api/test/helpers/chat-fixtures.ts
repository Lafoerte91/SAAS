import { expect } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { clientBotSchema, siteSchema, type ClientBot } from '@saas/shared';
import { visits } from '../../src/db/index.ts';
import type { BotsRuntime } from '../../src/modules/bots/runtime.ts';
import {
  runUpdateJob,
  type UpdateWorkerDeps,
} from '../../src/modules/conversations/process-update.ts';
import { botsApp, cabinetCall, newOwner, type Person } from './bots-app.ts';
import { fakeBotsRuntime, newBotToken, type FakeBotsRuntime } from './fake-platform.ts';
import { captureLogs } from './log-capture.ts';
import type { ProductTestDatabase } from './product-database.ts';

// Чаты для тестов TASK-025: владелец, активный бот, сайт, привязанный к боту, и доставка
// событий Telegram через настоящий вебхук и разбор (заглушка вместо Telegram).

export type ChatSetup = {
  app: FastifyInstance;
  runtime: FakeBotsRuntime;
  owner: Person;
  bot: ClientBot;
  token: string;
  secret: string;
  siteId: string;
  siteDomain: string;
  sleeps: number[];
  deps: UpdateWorkerDeps;
  logs: ReturnType<typeof captureLogs>;
};

let domainCounter = 0;

export async function chatSetup(
  opened: FastifyInstance[],
  database: ProductTestDatabase,
  limits: BotsRuntime['limits'] = {},
): Promise<ChatSetup> {
  const runtime = fakeBotsRuntime(limits);
  const logs = captureLogs();
  const app = botsApp(runtime, logs);
  opened.push(app);
  const owner = await newOwner(database);
  const token = newBotToken(runtime.platforms.telegram);
  const connected = await cabinetCall(app, 'POST', '/api/bots', owner, { token });
  expect(connected.statusCode, connected.body).toBe(201);
  const bot = clientBotSchema.parse(connected.json<{ bot: unknown }>().bot);
  domainCounter += 1;
  const siteDomain = `chats${domainCounter}.ru`;
  const siteResponse = await cabinetCall(app, 'POST', '/api/sites', owner, { domain: siteDomain });
  const site = siteSchema.parse(siteResponse.json<{ site: unknown }>().site);
  await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, { siteIds: [site.id] });
  const sleeps: number[] = [];
  const deps: UpdateWorkerDeps = {
    platforms: runtime.platforms,
    cipher: runtime.cipher,
    log: app.log,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
  const secret = runtime.platforms.telegram.webhookOf(token)?.secret ?? '';
  return {
    app,
    runtime,
    owner,
    bot,
    token,
    secret,
    siteId: site.id,
    siteDomain,
    sleeps,
    deps,
    logs,
  };
}

let updateCounter = 50_000;

type Sender = { first_name?: string; last_name?: string; username?: string };

// Событие Telegram через вебхук и его разбор (одна попытка задачи).
export async function deliver(
  s: ChatSetup,
  message: Record<string, unknown>,
  chatId = 555,
  sender: Sender = { first_name: 'Анна' },
): Promise<void> {
  updateCounter += 1;
  const payload = {
    update_id: updateCounter,
    message: {
      message_id: 1,
      date: 1795693057,
      chat: { id: chatId, type: 'private' },
      from: { id: chatId, is_bot: false, ...sender },
      ...message,
    },
  };
  const before = s.runtime.queue.sent.length;
  const response = await s.app.inject({
    method: 'POST',
    url: `/api/webhooks/telegram/${s.bot.id}`,
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': s.secret },
    payload: JSON.stringify(payload),
  });
  expect(response.statusCode).toBe(200);
  const job = s.runtime.queue.sent[before];
  expect(job).toBeDefined();
  await runUpdateJob({ data: job?.data, retryCount: 0 }, s.deps);
}

export type VisitFields = Partial<typeof visits.$inferInsert>;

// Визит сайта напрямую в базе (суперпользователем): поля визита задаёт тест.
export async function newVisit(
  database: ProductTestDatabase,
  s: ChatSetup,
  code: string,
  fields: VisitFields = {},
): Promise<string> {
  const [row] = await database.db
    .insert(visits)
    .values({
      accountId: s.owner.accountId,
      siteId: s.siteId,
      platform: 'telegram',
      code,
      pageUrl: 'https://site.ru/price',
      expiresAt: new Date(Date.now() + 86_400_000),
      ...fields,
    })
    .returning({ id: visits.id });
  return row?.id ?? '';
}
