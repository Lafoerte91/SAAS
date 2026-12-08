// Интерфейс «площадка» (ТЗ 4.1): Telegram и MAX скрыты за ним, остальные модули
// не знают, с каким мессенджером работают. TASK-024 реализует часть для бота клиента:
// проверить токен, поставить и снять вебхук, отправить текст, разобрать событие.
// Проверка подписки и создание ссылок появятся с модулем подписок.
// В тестах площадка заменяется заглушкой с тем же интерфейсом (ТЗ 4.1, 13).

export type MessengerPlatform = 'telegram' | 'max';

// Бот по токену: номер в мессенджере и имя (только из ответа мессенджера).
export type BotIdentity = { messengerBotId: string; username: string };

export type Webhook = { url: string; secret: string };

// Содержимое сообщения посетителя.
// start: команда старта с параметром из ссылки (у Telegram «/start <параметр>») или без него.
// other: вложение, которое в первой версии хранится строкой «[вложение: вид]» (ТЗ 7.6).
export type MessageContent =
  | { type: 'start'; payload: string | null }
  | { type: 'text'; text: string }
  | { type: 'photo' | 'voice'; fileRef: string; caption: string | null }
  | { type: 'document'; fileRef: string; caption: string | null; fileName: string | null }
  | { type: 'other'; kind: string };

// Собеседник: имя и ник, если мессенджер их прислал (TASK-025, для списка чатов).
export type MessageSender = { name: string | null; username: string | null };

// Событие после разбора. ignored: событие не про личное сообщение посетителя
// (правка, группа, бот, неизвестный тип): по ТЗ 10 помечается обработанным.
// chatId: номер личного чата посетителя с ботом, на него уходят ответы.
export type PlatformEvent =
  | { type: 'message'; chatId: string; sender: MessageSender; content: MessageContent }
  | { type: 'ignored' };

export interface BotPlatform {
  readonly platform: MessengerPlatform;
  getBot(token: string): Promise<BotIdentity>;
  setWebhook(token: string, webhook: Webhook): Promise<void>;
  deleteWebhook(token: string): Promise<void>;
  sendText(token: string, chatId: string, text: string): Promise<void>;
  // Номер события из тела вебхука или null, если общая форма не та (ТЗ 10, шаг 3).
  updateIdOf(payload: unknown): number | null;
  parseEvent(payload: unknown): PlatformEvent;
}

// Площадки по мессенджеру. Пока только Telegram, MAX добавится сюда же.
export type BotPlatforms = { telegram: BotPlatform };

// Почему запрос к мессенджеру не удался:
// - unauthorized: токен неверен или отозван (у Telegram 401; у getMe ещё 404);
// - rate_limited: слишком часто (429), ждать retryAfterSeconds;
// - unavailable: сеть, таймаут, ответ не той формы;
// - rejected: мессенджер отказал по другой причине (errorCode, если есть; у Telegram 403,
//   когда посетитель заблокировал бота).
export type PlatformErrorKind = 'unauthorized' | 'rate_limited' | 'unavailable' | 'rejected';

// Ошибка площадки. Текст постоянный, без адреса запроса, токена и текста мессенджера:
// ошибка уходит в журнал и в очередь (требование Т-13). Исходная ошибка в cause не кладётся.
export class PlatformError extends Error {
  override name = 'PlatformError';
  readonly kind: PlatformErrorKind;
  readonly retryAfterSeconds: number | undefined;
  readonly errorCode: number | undefined;

  constructor(
    kind: PlatformErrorKind,
    details: { retryAfterSeconds?: number; errorCode?: number } = {},
  ) {
    super(`запрос к мессенджеру не удался: ${kind}`);
    this.kind = kind;
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.errorCode = details.errorCode;
  }
}
