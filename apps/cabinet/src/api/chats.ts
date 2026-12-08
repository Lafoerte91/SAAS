import {
  chatDetailResponseSchema,
  chatListResponseSchema,
  chatMessageResponseSchema,
  chatMessagesResponseSchema,
  type ChatDetailResponse,
  type ChatListResponse,
  type ChatMessage,
  type ChatMessagesResponse,
} from '@saas/shared';
import { apiPath, apiRequest, apiRequestWithoutBody } from './client.ts';

// Запросы чатов (маршруты TASK-025: apps/api/src/modules/conversations/routes.ts).
// Ответы проверяются общими схемами.

// Курсор следующей страницы пришёл с сервера и проверен схемой (цифры, _, номер строки):
// знаков, меняющих адрес, в нём нет. encodeURIComponent на всякий случай.
function withCursor(path: string, cursor: string | null): string {
  return cursor === null ? path : `${path}?cursor=${encodeURIComponent(cursor)}`;
}

export function fetchChats(cursor: string | null = null): Promise<ChatListResponse> {
  return apiRequest(withCursor('/api/chats', cursor), chatListResponseSchema);
}

export function fetchChat(chatId: string): Promise<ChatDetailResponse> {
  return apiRequest(apiPath`/api/chats/${chatId}`, chatDetailResponseSchema);
}

export function fetchMessages(
  chatId: string,
  cursor: string | null = null,
): Promise<ChatMessagesResponse> {
  return apiRequest(
    withCursor(apiPath`/api/chats/${chatId}/messages`, cursor),
    chatMessagesResponseSchema,
  );
}

// clientKey: ключ повтора, один на отправку. Повтор с тем же ключом сообщение не дублирует.
export async function sendReply(
  chatId: string,
  text: string,
  clientKey: string,
): Promise<ChatMessage> {
  const init = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, clientKey }),
  };
  const path = apiPath`/api/chats/${chatId}/messages`;
  return (await apiRequest(path, chatMessageResponseSchema, init)).message;
}

export function markChatRead(chatId: string): Promise<void> {
  return apiRequestWithoutBody(apiPath`/api/chats/${chatId}/read`, { method: 'POST' });
}
