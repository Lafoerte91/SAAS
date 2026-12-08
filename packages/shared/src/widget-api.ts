import { z } from 'zod';
import { visitCodeSchema } from './visit-code.ts';
import { widgetSettingsSchema } from './widget-settings.ts';

// Схемы публичных адресов скрипта виджета (ТЗ 6.2, 7.5, 7.10; TASK-022).
// Сервер проверяет по ним запросы скрипта, скрипт (TASK-023) собирает по ним запросы
// и проверяет ответы.

// Мессенджеры, в которые ведёт виджет.
export const messengerPlatforms = ['telegram', 'max'] as const;

// События виджета для счётчиков по дням (ТЗ 7.10): окно выбора открыто, показано окно
// по таймеру, показано окно при уходе. Загрузка виджета: отдельный адрес /load.
export const widgetEventTypes = ['open', 'timer_show', 'exit_show'] as const;

export const widgetEventRequestSchema = z.object({ type: z.enum(widgetEventTypes) });

// Пределы длины полей визита. Скрипт обрезает свои значения до них, сервер проверяет.
// Адрес 2048: обычный предел длины адреса в браузерах и счётчиках.
export const widgetApiLimits = {
  url: 2048,
  utm: 256,
  yclid: 64,
  // ClientID Метрики: число, сейчас около 19-20 цифр; 40 с запасом.
  clientId: 40,
} as const;

const limits = widgetApiLimits;

// Пустое значение (нет поля, null, пустая строка) превращается в null:
// скрипт берёт метки из адреса и document.referrer, там пусто это ''.
const emptyToNull = <T>(value: T | '' | null | undefined): T | null =>
  value === '' || value === null || value === undefined ? null : value;

function optionalText(max: number) {
  return z.string().trim().max(max).nullish().transform(emptyToNull);
}

// Адрес страницы: только http и https. javascript:, data: и другие схемы отклоняются:
// адреса покажет кабинет, а в CRM они уйдут ссылками.
const httpUrlSchema = z.url({ protocol: /^https?$/ }).max(limits.url);

const optionalHttpUrl = z.literal('').or(httpUrlSchema).nullish().transform(emptyToNull);

export const createVisitRequestSchema = z.object({
  platform: z.enum(messengerPlatforms),
  clientId: z
    .string()
    .regex(new RegExp(`^[0-9]{1,${limits.clientId}}$`))
    .nullish()
    .transform(emptyToNull),
  utmSource: optionalText(limits.utm),
  utmMedium: optionalText(limits.utm),
  utmCampaign: optionalText(limits.utm),
  utmContent: optionalText(limits.utm),
  utmTerm: optionalText(limits.utm),
  yclid: optionalText(limits.yclid),
  // Откуда пришёл посетитель, адрес первой страницы визита, адрес текущей страницы.
  referrer: optionalHttpUrl,
  landingUrl: optionalHttpUrl,
  pageUrl: httpUrlSchema,
});

export type CreateVisitRequest = z.input<typeof createVisitRequestSchema>;
export type VisitInput = z.output<typeof createVisitRequestSchema>;

// Ответ на визит: код для ссылки на бота. Объект, а не строка: ссылку на бота (TASK-024)
// можно будет добавить новым полем, не ломая скрипты, которые уже стоят на сайтах.
export const createVisitResponseSchema = z.object({ code: visitCodeSchema });

// Имя бота Telegram: 5-32 латинских букв, цифр и _ (https://core.telegram.org/bots/features,
// раздел про имя бота у BotFather). Строгая форма важна: имя попадает в адрес ссылки на бота.
export const botUsernameSchema = z.string().regex(/^[A-Za-z0-9_]{5,32}$/);

// Ответ с настройками для скрипта. Только то, что нужно странице: настройки виджета,
// номер счётчика Метрики (для целей со страницы, ТЗ 7.4; он и так виден в коде сайта)
// и подключённые мессенджеры. Номеров сайта и аккаунта здесь нет.
// messengers: объекты, а не строки, чтобы TASK-024 добавил поля без смены формы.
// До TASK-024 (боты) список пустой.
// username: имя бота для ссылки https://t.me/<имя>?start=<код> (TASK-023). Необязательное:
// ответ без него остаётся верным, скрипт показывает мессенджер только с именем бота.
export const widgetPublicSettingsResponseSchema = z.object({
  settings: widgetSettingsSchema,
  metrikaCounterId: z.string().nullable(),
  messengers: z.array(
    z.object({
      platform: z.enum(messengerPlatforms),
      username: botUsernameSchema.optional(),
    }),
  ),
});

export type WidgetPublicSettingsResponse = z.infer<typeof widgetPublicSettingsResponseSchema>;
