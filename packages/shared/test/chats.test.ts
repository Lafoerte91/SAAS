import { describe, expect, it } from 'vitest';
import {
  chatCursorSchema,
  chatDetailResponseSchema,
  chatListResponseSchema,
  chatMessageSchema,
  chatMessagesResponseSchema,
  clientKeySchema,
  replyTextLimits,
  sendReplyRequestSchema,
} from '../src/index.ts';

// TASK-025: схемы чатов кабинета (список, история, ответ).

const ID = '11111111-1111-4111-8111-111111111111';
const AT = '2026-12-08T10:00:00.000Z';

function message(change: Record<string, unknown> = {}) {
  return {
    id: ID,
    direction: 'in',
    type: 'text',
    text: 'Здравствуйте',
    fileName: null,
    status: null,
    error: null,
    visitId: null,
    createdAt: AT,
    ...change,
  };
}

function visit() {
  return {
    id: ID,
    siteDomain: 'site.ru',
    landingUrl: 'https://site.ru/',
    pageUrl: 'https://site.ru/price',
    referrer: null,
    utmSource: 'yandex',
    utmMedium: null,
    utmCampaign: null,
    utmContent: null,
    utmTerm: null,
    yclid: null,
    clientId: '123',
    createdAt: AT,
  };
}

function chat() {
  return {
    id: ID,
    platform: 'telegram',
    botUsername: 'shop_bot',
    visitorName: 'Анна',
    visitorUsername: null,
    lastMessage: message(),
    lastMessageAt: AT,
    hasUnread: true,
    lastVisit: visit(),
  };
}

describe('ответ из кабинета', () => {
  it('предел текста 4096 символов: как у sendMessage в Telegram', () => {
    expect(replyTextLimits.max).toBe(4096);
    const key = 'AbCdEfGhIjKlMnOp';
    expect(sendReplyRequestSchema.parse({ text: '  да ', clientKey: key })).toEqual({
      text: 'да',
      clientKey: key,
    });
    expect(
      sendReplyRequestSchema.safeParse({ text: 'я'.repeat(4096), clientKey: key }).success,
    ).toBe(true);
    expect(
      sendReplyRequestSchema.safeParse({ text: 'я'.repeat(4097), clientKey: key }).success,
    ).toBe(false);
    expect(sendReplyRequestSchema.safeParse({ text: '   ', clientKey: key }).success).toBe(false);
  });

  it.each([
    ['короткий', 'abc'],
    ['со знаками', 'AbCdEfGh/IjKlMnOp'],
    ['слишком длинный', 'a'.repeat(65)],
  ])('ключ повтора %s: отклоняется', (_name, value) => {
    expect(clientKeySchema.safeParse(value).success).toBe(false);
  });
});

describe('курсор страниц', () => {
  it('время в микросекундах и номер строки', () => {
    expect(chatCursorSchema.safeParse(`1796711879665000_${ID}`).success).toBe(true);
  });

  it.each([
    '',
    'abc',
    `-1_${ID}`,
    `1_${ID}x`,
    '1_AAAAAAAA-1111-4111-8111-111111111111',
    `${'9'.repeat(19)}_${ID}`,
  ])('неверный курсор %s отклоняется', (value) => {
    expect(chatCursorSchema.safeParse(value).success).toBe(false);
  });
});

describe('ответы сервера', () => {
  it('список чатов, история и чат проходят схемы', () => {
    expect(chatListResponseSchema.parse({ chats: [chat()], nextCursor: null }).chats).toHaveLength(
      1,
    );
    expect(
      chatMessagesResponseSchema.parse({ messages: [message()], nextCursor: `1_${ID}` }).nextCursor,
    ).toBe(`1_${ID}`);
    expect(
      chatDetailResponseSchema.parse({ chat: chat(), botActive: true, visits: [visit()] }).visits,
    ).toHaveLength(1);
  });

  it('исходящее со статусом и ошибкой; служебная строка /start', () => {
    expect(
      chatMessageSchema.parse(message({ direction: 'out', status: 'failed', error: 'blocked' }))
        .error,
    ).toBe('blocked');
    expect(chatMessageSchema.parse(message({ type: 'start', text: null, visitId: ID })).type).toBe(
      'start',
    );
    expect(chatMessageSchema.safeParse(message({ status: 'odd' })).success).toBe(false);
  });
});
