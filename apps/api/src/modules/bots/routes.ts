import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  botSitesRequestSchema,
  connectBotRequestSchema,
  defaultWelcomeText,
  updateBotRequestSchema,
  type BotListResponse,
  type ClientBot,
} from '@saas/shared';
import { DatabaseError } from '../../db/index.ts';
import { HttpError } from '../../http-error.ts';
import { TokenDecryptError } from '../../token-cipher.ts';
import { RateLimiter } from '../auth/rate-limiter.ts';
import { withMember } from '../auth/with-member.ts';
import { PlatformError, type BotIdentity, type BotPlatform } from '../platforms/platform.ts';
import { existingSiteIds } from '../sites/sites.ts';
import { hashSecretToken, newSecretToken } from '../auth/secret-token.ts';
import {
  deleteBot,
  findBot,
  listBots,
  readBotSecrets,
  saveBot,
  setBotSites,
  setBotStatus,
  setWelcomeText,
  tokenContext,
} from './client-bots.ts';
import { defaultBotLimits, webhookUrl, type BotsRuntime } from './runtime.ts';

// Маршруты ботов клиента в кабинете (ТЗ 7.6, TASK-024). Внутри /api (src/api.ts):
// там проверка Origin у изменяющих запросов и Cache-Control: no-store.
// Номер аккаунта только из сессии (withMember). Список видят все участники аккаунта,
// подключить, отключить, удалить, привязать к сайтам и сменить приветствие может только
// владелец (критерий TASK-024: боты входят в список действий владельца, with-member.ts).
//
// Запросы к Telegram идут между транзакциями, а не внутри: сетевой запрос не держит
// соединение с базой. Поэтому withMember вызывается несколько раз, каждый раз с проверкой
// членства и роли.

// Тела маленькие: токен, приветствие до 1000 символов, до 50 номеров сайтов.
const routeOptions = { bodyLimit: 16_384 };

const owner = { role: 'owner' as const };

const paramsSchema = z.object({ botId: z.uuid() });

const notFound = () => new HttpError(404, 'not_found');
const botsDisabled = () => new HttpError(503, 'bots_disabled');

export function registerBotRoutes(api: FastifyInstance, runtime: BotsRuntime | undefined): void {
  const connectLimiter = new RateLimiter(
    runtime?.limits?.connectsPerAccount ?? defaultBotLimits.connectsPerAccount,
  );

  api.get('/bots', (request): Promise<BotListResponse> =>
    withMember(request, async (tx, member) => ({
      bots: await listBots(tx, member.accountId),
      enabled: runtime !== undefined,
    })),
  );

  api.post('/bots', routeOptions, (request, reply) =>
    connect(request, reply, enabled(runtime), connectLimiter),
  );

  api.put('/bots/:botId', routeOptions, async (request) => {
    const botId = botIdFromParams(request);
    const body = updateBotRequestSchema.parse(request.body);
    const bot = await withMember(
      request,
      async (tx, member) =>
        (await setWelcomeText(tx, member.accountId, botId, body.welcomeText))
          ? findBot(tx, member.accountId, botId)
          : undefined,
      owner,
    );
    return { bot: found(bot) };
  });

  api.put('/bots/:botId/sites', routeOptions, async (request) => {
    const botId = botIdFromParams(request);
    const body = botSitesRequestSchema.parse(request.body);
    const bot = await withMember(
      request,
      async (tx, member) => {
        const current = await findBot(tx, member.accountId, botId);
        const known = await existingSiteIds(tx, member.accountId, body.siteIds);
        // Сайт другого аккаунта или несуществующий: 404, как у чужого бота.
        if (current === undefined || known.length !== body.siteIds.length) {
          return undefined;
        }
        await setBotSites(tx, member.accountId, botId, current.platform, body.siteIds);
        return findBot(tx, member.accountId, botId);
      },
      owner,
    );
    return { bot: found(bot) };
  });

  api.post('/bots/:botId/disconnect', async (request) => {
    const botId = botIdFromParams(request);
    const live = enabled(runtime);
    await removeWebhook(request, live, botId);
    const bot = await withMember(
      request,
      async (tx, member) =>
        (await setBotStatus(tx, member.accountId, botId, 'disconnected'))
          ? findBot(tx, member.accountId, botId)
          : undefined,
      owner,
    );
    return { bot: found(bot) };
  });

  api.delete('/bots/:botId', async (request, reply) => {
    const botId = botIdFromParams(request);
    await removeWebhook(request, enabled(runtime), botId);
    const deleted = await withMember(
      request,
      (tx, member) => deleteBot(tx, member.accountId, botId),
      owner,
    );
    if (!deleted) {
      throw notFound();
    }
    return reply.code(204).send();
  });
}

// Подключение бота по токену (ТЗ 7.6).
// 1. Владелец и предел частоты (до запросов к Telegram).
// 2. getMe: токен настоящий, номер и имя бота только из ответа Telegram.
// 3. Запись бота (новый или новые данные отключённого) со статусом disconnected:
//    уникальность бота во всём сервисе проверяется до вебхука.
// 4. setWebhook на адрес с номером бота, со случайным секретом (в базе только хеш).
// 5. Статус active.
async function connect(
  request: FastifyRequest,
  reply: FastifyReply,
  runtime: BotsRuntime,
  limiter: RateLimiter,
) {
  const { token } = connectBotRequestSchema.parse(request.body);
  await withMember(
    request,
    async (_tx, member) => {
      // Внутри работы: ключ предела это аккаунт из сессии, он известен только здесь.
      if (!limiter.take(member.accountId)) {
        throw new HttpError(429, 'too_many_requests');
      }
    },
    owner,
  );
  const platform = runtime.platforms.telegram;
  const identity = await askMessenger(() => platform.getBot(token));
  const secret = newSecretToken();
  const botId = await saveConnectingBot(request, runtime, platform, identity, token, secret);
  await askMessenger(() =>
    platform.setWebhook(token, { url: webhookUrl(runtime.publicUrl, botId), secret }),
  );
  const bot = await withMember(
    request,
    async (tx, member) =>
      (await setBotStatus(tx, member.accountId, botId, 'active'))
        ? findBot(tx, member.accountId, botId)
        : undefined,
    owner,
  );
  return reply.code(201).send({ bot: found(bot) });
}

async function saveConnectingBot(
  request: FastifyRequest,
  runtime: BotsRuntime,
  platform: BotPlatform,
  identity: BotIdentity,
  token: string,
  secret: string,
): Promise<string> {
  let result;
  try {
    result = await withMember(
      request,
      (tx, member) =>
        saveBot(tx, member.accountId, {
          platform: platform.platform,
          messengerBotId: identity.messengerBotId,
          username: identity.username,
          encryptToken: (botId) => runtime.cipher.encrypt(token, tokenContext(botId)),
          webhookSecretHash: hashSecretToken(secret),
          welcomeText: defaultWelcomeText,
        }),
      owner,
    );
  } catch (error) {
    // Бот уже подключён в другом аккаунте: уникальный ключ (platform, messenger_bot_id).
    // Токен у того, кто его прислал, значит, бот и так его: сообщить об этом можно.
    if (
      error instanceof DatabaseError &&
      error.code === '23505' &&
      error.constraint === 'client_bots_platform_bot_unique'
    ) {
      throw new HttpError(409, 'bot_taken');
    }
    throw error;
  }
  if (result === 'already_connected') {
    throw new HttpError(409, 'bot_already_connected');
  }
  if (result === 'limit_reached') {
    throw new HttpError(409, 'bot_limit_reached');
  }
  return result.botId;
}

// Снять вебхук перед отключением или удалением активного бота. Токен уже недействителен
// (401) или не расшифровывается (сменили ключ): снимать нечего, бот всё равно отключается.
async function removeWebhook(
  request: FastifyRequest,
  runtime: BotsRuntime,
  botId: string,
): Promise<void> {
  const secrets = await withMember(
    request,
    (tx, member) => readBotSecrets(tx, member.accountId, botId),
    owner,
  );
  if (secrets === undefined) {
    throw notFound();
  }
  if (secrets.status !== 'active') {
    return;
  }
  let token: string;
  try {
    token = runtime.cipher.decrypt(secrets.tokenEncrypted, tokenContext(botId));
  } catch (error) {
    if (error instanceof TokenDecryptError) {
      return;
    }
    throw error;
  }
  try {
    await askMessenger(() => runtime.platforms.telegram.deleteWebhook(token));
  } catch (error) {
    if (error instanceof HttpError && error.code === 'invalid_bot_token') {
      return;
    }
    throw error;
  }
}

// Запрос к мессенджеру. Ошибка площадки превращается в ответ кабинету с постоянным кодом:
// токен и текст Telegram в ответ и в журнал не попадают.
async function askMessenger<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof PlatformError)) {
      throw error;
    }
    if (error.kind === 'unauthorized') {
      throw new HttpError(400, 'invalid_bot_token');
    }
    // rejected: Telegram ответил отказом по другой причине (например, у бота нет имени).
    // unavailable, rate_limited: сеть или Telegram не ответил; можно повторить позже.
    throw error.kind === 'rejected'
      ? new HttpError(400, 'messenger_rejected')
      : new HttpError(502, 'messenger_unavailable');
  }
}

function enabled(runtime: BotsRuntime | undefined): BotsRuntime {
  if (runtime === undefined) {
    throw botsDisabled();
  }
  return runtime;
}

function found(bot: ClientBot | undefined): ClientBot {
  if (bot === undefined) {
    throw notFound();
  }
  return bot;
}

// Номер бота из адреса. Не UUID: 404, как у чужого бота.
function botIdFromParams(request: FastifyRequest): string {
  const parsed = paramsSchema.safeParse(request.params);
  if (!parsed.success) {
    throw notFound();
  }
  return parsed.data.botId.toLowerCase();
}
