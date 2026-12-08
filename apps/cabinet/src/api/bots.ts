import {
  botListResponseSchema,
  botResponseSchema,
  type BotListResponse,
  type ClientBot,
} from '@saas/shared';
import { apiPath, apiRequest, apiRequestWithoutBody } from './client.ts';

// Запросы ботов клиента (маршруты TASK-024: apps/api/src/modules/bots/routes.ts).
// Ответы проверяются общими схемами: в них нет токена, только имя бота и статус.

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export function fetchBots(): Promise<BotListResponse> {
  return apiRequest('/api/bots', botListResponseSchema);
}

// token уже проверен схемой botTokenSchema на странице.
export async function connectBot(token: string): Promise<ClientBot> {
  return (await apiRequest('/api/bots', botResponseSchema, jsonInit('POST', { token }))).bot;
}

export async function saveWelcomeText(botId: string, welcomeText: string): Promise<ClientBot> {
  const init = jsonInit('PUT', { welcomeText });
  return (await apiRequest(apiPath`/api/bots/${botId}`, botResponseSchema, init)).bot;
}

export async function saveBotSites(botId: string, siteIds: string[]): Promise<ClientBot> {
  const init = jsonInit('PUT', { siteIds });
  return (await apiRequest(apiPath`/api/bots/${botId}/sites`, botResponseSchema, init)).bot;
}

export async function disconnectBot(botId: string): Promise<ClientBot> {
  const path = apiPath`/api/bots/${botId}/disconnect`;
  return (await apiRequest(path, botResponseSchema, { method: 'POST' })).bot;
}

export function deleteBot(botId: string): Promise<void> {
  return apiRequestWithoutBody(apiPath`/api/bots/${botId}`, { method: 'DELETE' });
}
