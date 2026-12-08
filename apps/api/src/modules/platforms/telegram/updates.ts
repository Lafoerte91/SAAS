import { z } from 'zod';
import type { MessageContent, PlatformEvent } from '../platform.ts';

// Разбор событий Telegram (TASK-024). Объекты Update, Message, PhotoSize, Document, Voice:
// https://core.telegram.org/bots/api#update и #message. Всё, что пришло от Telegram,
// проверяется схемой до использования (ТЗ 11). Неизвестные поля пропускаются:
// Telegram добавляет новые поля часто, событие из-за них не должно стать «негодным».

// Общая форма события для вебхука (ТЗ 10, шаг 3): объект с целым неотрицательным update_id.
const updateSchema = z.looseObject({ update_id: z.number().int().nonnegative() });

export function telegramUpdateIdOf(payload: unknown): number | null {
  const parsed = updateSchema.safeParse(payload);
  return parsed.success ? parsed.data.update_id : null;
}

// Номера пользователя и чата до 52 бит (раздел User и Chat): в number помещаются точно.
const fileSchema = z.looseObject({ file_id: z.string().min(1) });

const messageSchema = z.looseObject({
  chat: z.looseObject({ id: z.number().int(), type: z.string() }),
  from: z.looseObject({ id: z.number().int(), is_bot: z.boolean() }).optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  photo: z.array(fileSchema).min(1).optional(),
  document: fileSchema.optional(),
  voice: fileSchema.optional(),
});

type TelegramMessage = z.infer<typeof messageSchema>;

const messageUpdateSchema = z.looseObject({ message: messageSchema });

// Виды вложений, которые в первой версии хранятся строкой «[вложение: вид]» (ТЗ 7.6).
// Имена полей Message из документации. Порядок важен: у анимации по документации
// заполнено и поле document, поэтому animation проверяется раньше, чем файл.
const otherKinds = [
  'animation',
  'sticker',
  'video',
  'video_note',
  'audio',
  'contact',
  'location',
  'venue',
  'poll',
  'dice',
  'story',
] as const;

export function parseTelegramEvent(payload: unknown): PlatformEvent {
  const parsed = messageUpdateSchema.safeParse(payload);
  if (!parsed.success) {
    return { type: 'ignored' };
  }
  const message = parsed.data.message;
  // Только личное сообщение человека боту. Группы и сообщения ботов чатами виджета не являются.
  if (message.chat.type !== 'private' || message.from === undefined || message.from.is_bot) {
    return { type: 'ignored' };
  }
  return { type: 'message', chatId: String(message.chat.id), content: contentOf(message) };
}

function contentOf(message: TelegramMessage): MessageContent {
  const other = otherKinds.find((kind) => kind in message);
  if (other !== undefined) {
    return { type: 'other', kind: other };
  }
  const caption = message.caption ?? null;
  // Фото приходит списком размеров по возрастанию (PhotoSize): берём последний, самый крупный.
  const largestPhoto = message.photo?.at(-1);
  if (largestPhoto !== undefined) {
    return { type: 'photo', fileRef: largestPhoto.file_id, caption };
  }
  if (message.document !== undefined) {
    return { type: 'document', fileRef: message.document.file_id, caption };
  }
  if (message.voice !== undefined) {
    return { type: 'voice', fileRef: message.voice.file_id, caption };
  }
  if (message.text !== undefined) {
    return textContent(message.text);
  }
  return { type: 'other', kind: 'unknown' };
}

// Команда старта по документации глубоких ссылок (https://core.telegram.org/bots/features#deep-linking):
// по ссылке t.me/<бот>?start=<параметр> бот получает сообщение «/start <параметр>».
// Ровно «/start» или «/start » в начале; «/startx» и «нажал /start» это обычный текст.
function textContent(text: string): MessageContent {
  if (text === '/start') {
    return { type: 'start', payload: null };
  }
  if (text.startsWith('/start ')) {
    return { type: 'start', payload: text.slice('/start '.length) };
  }
  return { type: 'text', text };
}
