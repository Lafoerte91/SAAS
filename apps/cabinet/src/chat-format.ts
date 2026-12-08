import type { ChatMessage, ChatSummary, ChatVisit } from '@saas/shared';

// Тексты чатов для экрана (TASK-025). Всё, что прислал посетитель или менеджер, выводится
// только через {{ }} (Vue вставляет текст, а не разметку); здесь строки только собираются.

// Строка сообщения. Вложения в первой версии показываются строкой с типом: файл скачивается
// по адресу с токеном бота, кабинету его не отдаём (скачивание через свой сервер позже).
export function messageText(message: ChatMessage): string {
  const caption = message.text === null || message.text === '' ? '' : ` ${message.text}`;
  switch (message.type) {
    case 'start':
      return 'Посетитель начал чат';
    case 'photo':
      return `[фото]${caption}`;
    case 'document':
      return `${message.fileName === null ? '[файл]' : `[файл: ${message.fileName}]`}${caption}`;
    case 'voice':
      return `[голосовое]${caption}`;
    default:
      return message.text ?? '';
  }
}

// Почему не доставлено: текст для менеджера по коду сервера.
const deliveryErrors: Record<NonNullable<ChatMessage['error']>, string> = {
  blocked: 'Не доставлено: посетитель заблокировал бота.',
  bot_disconnected: 'Не доставлено: бот отключён. Подключите его заново на странице «Боты».',
  rate_limited: 'Не доставлено: Telegram просит подождать. Отправьте ещё раз через минуту.',
  failed: 'Не доставлено. Отправьте ещё раз.',
};

export function deliveryText(message: ChatMessage): string {
  if (message.status === 'sending') {
    return 'Отправляется…';
  }
  if (message.status === 'sent') {
    return 'Отправлено';
  }
  if (message.status === 'failed') {
    return deliveryErrors[message.error ?? 'failed'];
  }
  return '';
}

// Собеседник: имя, иначе ник, иначе общее слово.
export function visitorTitle(chat: ChatSummary): string {
  if (chat.visitorName !== null) {
    return chat.visitorName;
  }
  return chat.visitorUsername === null ? 'Посетитель' : `@${chat.visitorUsername}`;
}

// Источник визита одной строкой: utm_source, иначе сайт, откуда пришёл, иначе прямой заход.
export function visitSource(visit: ChatVisit | null): string {
  if (visit === null) {
    return 'без источника';
  }
  if (visit.utmSource !== null) {
    return visit.utmSource;
  }
  if (visit.referrer !== null) {
    return safeHttpUrl(visit.referrer)?.host ?? visit.referrer;
  }
  return 'прямой заход';
}

// Адрес для ссылки: только http и https после разбора адреса. Остальное (javascript:, data:
// и прочее, что могло попасть в базу) ссылкой не становится и выводится текстом.
// Сервер уже проверяет адреса визитов, здесь повторная проверка (заметки security TASK-022).
export function safeHttpUrl(value: string | null): URL | null {
  if (value === null) {
    return null;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

// Ключ повтора для ответа: 24 случайных символа A-Z a-z 0-9 _ -.
// getRandomValues, а не randomUUID: он есть и вне HTTPS (например, на 127.0.0.1 по IP сети).
const KEY_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

export function newClientKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  // 64 знака в алфавите: остаток от деления на 64 не даёт перекоса.
  return Array.from(bytes, (byte) => KEY_ALPHABET[byte % 64] ?? 'A').join('');
}
