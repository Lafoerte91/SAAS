import { z } from 'zod';
import { botUsernameSchema, messengerPlatforms } from './widget-api.ts';

// Схемы чатов в кабинете (ТЗ 7.5, 7.6, решение В-11; TASK-025): список чатов, история,
// визиты чата и ответ менеджера. Сервер собирает ответы и проверяет запросы по ним,
// кабинет проверяет ответы сервера.

// ---------- Ответ менеджера ----------

// Предел из документации sendMessage: текст 1–4096 символов после разбора разметки
// (https://core.telegram.org/bots/api#sendmessage). Ответ уходит без parse_mode,
// разметки нет, поэтому предел относится к тексту как есть.
export const replyTextLimits = { max: 4096 } as const;

const replyError = `Ответ: от 1 до ${replyTextLimits.max} символов`;

export const replyTextSchema = z
  .string({ error: replyError })
  .trim()
  .min(1, { error: replyError })
  .max(replyTextLimits.max, { error: replyError });

// Ключ повтора (идемпотентности): кабинет создаёт его один раз на отправку. Тот же ключ
// второй раз (двойной клик, повтор после сбоя сети) не создаёт второе сообщение.
export const clientKeySchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

export const sendReplyRequestSchema = z.object({
  text: replyTextSchema,
  clientKey: clientKeySchema,
});

export type SendReplyRequest = z.infer<typeof sendReplyRequestSchema>;

// ---------- Страницы ----------

// Курсор следующей страницы: время строки в микросекундах от 1970 года и номер строки.
// Почему микросекунды, а не дата строкой: база хранит время с точностью до микросекунды,
// а дата JavaScript только до миллисекунды; с ней строки одной миллисекунды терялись бы.
export const chatCursorSchema = z
  .string()
  .regex(/^[0-9]{1,18}_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

// ---------- Ответы ----------

// start: служебная строка «Посетитель начал чат» (команда /start). Остальное как в messages.
export const chatMessageTypes = ['text', 'photo', 'document', 'voice', 'other', 'start'] as const;

// Статус доставки исходящего: отправляется, отправлено, ошибка. У входящих null.
export const chatMessageStatuses = ['sending', 'sent', 'failed'] as const;

// Почему не доставлено: посетитель заблокировал бота, бот отключён (токен отозван),
// Telegram просит подождать дольше, чем мы ждём, другая ошибка.
export const chatMessageErrors = ['blocked', 'bot_disconnected', 'rate_limited', 'failed'] as const;

// Даты как в других ответах сервера: строка ISO со смещением.
const dateTime = z.iso.datetime({ offset: true });

export const chatMessageSchema = z.object({
  id: z.uuid(),
  direction: z.enum(['in', 'out']),
  type: z.enum(chatMessageTypes),
  // Текст посетителя или менеджера, подпись к вложению. Выводится только как текст.
  text: z.string().nullable(),
  // Имя файла у документа (если Telegram его прислал).
  fileName: z.string().nullable(),
  status: z.enum(chatMessageStatuses).nullable(),
  error: z.enum(chatMessageErrors).nullable(),
  // У строки /start: визит, с которым пришёл посетитель (или null: «без источника»).
  visitId: z.uuid().nullable(),
  createdAt: dateTime,
});

export type ChatMessage = z.infer<typeof chatMessageSchema>;

// Визит чата: откуда пришёл посетитель (ТЗ 7.5). Адреса и метки как прислал посетитель:
// выводятся только как текст, ссылкой адрес становится после проверки http(s) в кабинете.
export const chatVisitSchema = z.object({
  id: z.uuid(),
  siteDomain: z.string(),
  landingUrl: z.string().nullable(),
  pageUrl: z.string(),
  referrer: z.string().nullable(),
  utmSource: z.string().nullable(),
  utmMedium: z.string().nullable(),
  utmCampaign: z.string().nullable(),
  utmContent: z.string().nullable(),
  utmTerm: z.string().nullable(),
  yclid: z.string().nullable(),
  clientId: z.string().nullable(),
  // Время визита (клик в виджете).
  createdAt: dateTime,
});

export type ChatVisit = z.infer<typeof chatVisitSchema>;

export const chatSummarySchema = z.object({
  id: z.uuid(),
  platform: z.enum(messengerPlatforms),
  botUsername: botUsernameSchema,
  // Имя и ник собеседника, если мессенджер их прислал.
  visitorName: z.string().nullable(),
  visitorUsername: z.string().nullable(),
  // Последнее сообщение; текст обрезан для списка.
  lastMessage: chatMessageSchema.nullable(),
  lastMessageAt: dateTime,
  // Есть входящие после последнего просмотра чата.
  hasUnread: z.boolean(),
  // Последний визит; null: «без источника».
  lastVisit: chatVisitSchema.nullable(),
});

export type ChatSummary = z.infer<typeof chatSummarySchema>;

export const chatListResponseSchema = z.object({
  chats: z.array(chatSummarySchema),
  nextCursor: chatCursorSchema.nullable(),
});

export type ChatListResponse = z.infer<typeof chatListResponseSchema>;

// Чат целиком: шапка, все визиты (новые первыми), можно ли отвечать (бот подключён).
export const chatDetailResponseSchema = z.object({
  chat: chatSummarySchema,
  botActive: z.boolean(),
  visits: z.array(chatVisitSchema),
});

export type ChatDetailResponse = z.infer<typeof chatDetailResponseSchema>;

// Страница истории: от новых к старым.
export const chatMessagesResponseSchema = z.object({
  messages: z.array(chatMessageSchema),
  nextCursor: chatCursorSchema.nullable(),
});

export type ChatMessagesResponse = z.infer<typeof chatMessagesResponseSchema>;

export const chatMessageResponseSchema = z.object({ message: chatMessageSchema });
