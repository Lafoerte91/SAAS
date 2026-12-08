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

// Текст ссылки (TASK-027): тот же разобранный адрес, что и в href, только имя сайта
// из punycode (xn--...) переведено в читаемый вид: «пример.рф» вместо «xn--e1afmkfd.xn--p1ai».
// Почему из разобранного адреса, а не строка как прислал посетитель: текст и href должны
// показывать одно и то же место; исходная строка могла выглядеть иначе, чем адрес,
// куда на самом деле ведёт ссылка. Путь и параметры остаются как в href (с %-кодами).
export function readableUrl(url: URL): string {
  const host = readableHost(url.hostname);
  const credentials =
    url.username === '' ? '' : `${url.username}${url.password === '' ? '' : `:${url.password}`}@`;
  const port = url.port === '' ? '' : `:${url.port}`;
  return `${url.protocol}//${credentials}${host}${port}${url.pathname}${url.search}${url.hash}`;
}

// Имя сайта в читаемом виде. Любая ошибка разбора (круг 2): исходное имя хоста как есть,
// отрисовка страницы не падает.
function readableHost(hostname: string): string {
  try {
    return hostname.split('.').map(readableLabel).join('.');
  } catch {
    return hostname;
  }
}

// Часть имени сайта: xn--... переводится в юникод, остальное как есть.
// Не разобралась (неверный punycode): остаётся как есть, ничего не теряется.
function readableLabel(label: string): string {
  if (!label.startsWith('xn--')) {
    return label;
  }
  return decodePunycode(label.slice('xn--'.length)) ?? label;
}

// Разбор punycode по RFC 3492, раздел 6.2. Почему свой: в браузере нет встроенного
// перевода из punycode, а пакет ради двадцати строк не нужен. null: строка не punycode.
const BASE = 36;
const T_MIN = 1;
const T_MAX = 26;

function decodePunycode(input: string): string | null {
  const delimiter = input.lastIndexOf('-');
  const output = Array.from(
    input.slice(0, Math.max(delimiter, 0)),
    (char) => char.codePointAt(0) ?? 0,
  );
  if (output.some((code) => code >= 0x80)) {
    return null;
  }
  let codePoint = 128;
  let bias = 72;
  let index = 0;
  // По RFC разбор идёт после разделителя, только если перед ним есть базовые символы;
  // «-» в самом начале считается частью кода (и даёт ошибку разбора).
  let position = delimiter > 0 ? delimiter + 1 : 0;
  while (position < input.length) {
    const previous = index;
    let weight = 1;
    for (let k = BASE; ; k += BASE) {
      const digit = digitOf(input.charCodeAt(position));
      position += 1;
      if (digit === null) {
        return null;
      }
      index += digit * weight;
      // Переполнение по RFC 3492 (6.4): числа больше 2^31 - 1 значат неверный код.
      // Без этой проверки длинная метка уводит числа в Infinity и NaN.
      if (!isSafeNumber(index)) {
        return null;
      }
      const threshold = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias;
      if (digit < threshold) {
        break;
      }
      weight *= BASE - threshold;
      if (!isSafeNumber(weight)) {
        return null;
      }
    }
    const length = output.length + 1;
    bias = adapt(index - previous, length, previous === 0);
    codePoint += Math.floor(index / length);
    index %= length;
    if (!Number.isFinite(codePoint) || codePoint > 0x10ffff) {
      return null;
    }
    output.splice(index, 0, codePoint);
    index += 1;
  }
  return String.fromCodePoint(...output);
}

const MAX_INT = 0x7fffffff;

function isSafeNumber(value: number): boolean {
  return Number.isFinite(value) && value <= MAX_INT;
}

// Цифра punycode: a-z это 0-25, 0-9 это 26-35. Конец строки или другой символ: null.
function digitOf(code: number): number | null {
  if (code >= 0x61 && code <= 0x7a) return code - 0x61;
  if (code >= 0x41 && code <= 0x5a) return code - 0x41;
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 26;
  return null;
}

function adapt(delta: number, length: number, first: boolean): number {
  let scaled = first ? Math.floor(delta / 700) : Math.floor(delta / 2);
  scaled += Math.floor(scaled / length);
  let k = 0;
  while (scaled > ((BASE - T_MIN) * T_MAX) / 2) {
    scaled = Math.floor(scaled / (BASE - T_MIN));
    k += BASE;
  }
  return k + Math.floor(((BASE - T_MIN + 1) * scaled) / (scaled + 38));
}

// Ключ повтора для ответа: 24 случайных символа A-Z a-z 0-9 _ -.
// getRandomValues, а не randomUUID: он есть и вне HTTPS (например, на 127.0.0.1 по IP сети).
const KEY_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

export function newClientKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  // 64 знака в алфавите: остаток от деления на 64 не даёт перекоса.
  return Array.from(bytes, (byte) => KEY_ALPHABET[byte % 64] ?? 'A').join('');
}
