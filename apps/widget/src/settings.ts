import type { WidgetSettings } from '@saas/shared';
import { parsePublicSettingsResponse } from './validate.ts';

// Настройки виджета с сервера. Ответ сервера для скрипта это внешние данные: без проверки
// не используются. Проверка той же формы, что схема сервера (validate.ts).
// Неверный ответ: null, виджет не показывается.

// Мессенджер, который виджет может показать: Telegram с именем бота.
// MAX пока не показывается: формат ссылки не проверен (вопрос В-1, вторая очередь).
export type Messenger = { platform: 'telegram'; username: string };

export type WidgetConfig = {
  settings: WidgetSettings;
  // Номер счётчика Метрики числом, как в примерах документации ym(XXXXXXXX, ...).
  counterId: number | null;
  messengers: Messenger[];
};

export function parseWidgetConfig(json: unknown): WidgetConfig | null {
  const parsed = parsePublicSettingsResponse(json);
  if (parsed === null) {
    return null;
  }
  const messengers = parsed.messengers.flatMap((messenger): Messenger[] =>
    messenger.platform === 'telegram' && messenger.username !== undefined
      ? [{ platform: 'telegram', username: messenger.username }]
      : [],
  );
  return {
    settings: parsed.settings,
    counterId: counterNumber(parsed.metrikaCounterId),
    messengers,
  };
}

// Номер счётчика: только цифры (так его проверяет кабинет). Пусто или 0: счётчика нет.
function counterNumber(value: string | null): number | null {
  if (value === null || !/^[0-9]{1,12}$/.test(value)) {
    return null;
  }
  const counter = Number(value);
  return counter > 0 ? counter : null;
}
