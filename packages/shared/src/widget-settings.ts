import { z } from 'zod';

// Настройки виджета сайта (ТЗ 7.1–7.3, 14.1; TASK-021). Одна схема на всех: кабинет проверяет
// по ней форму, сервер запрос и строку из базы, скрипт виджета (TASK-023) прочитает её же.
// Тексты ошибок на русском: кабинет показывает их у полей. Сервер отдаёт только имена полей.

// Стили виджета. Пока один: «Строгий» из docs/design/widget-mockups.html (ТЗ 14.1).
// Перечисление, чтобы другой стиль добавлялся одним значением, без смены формы настроек.
export const widgetStyles = ['strict'] as const;

export const widgetCorners = ['bottom-right', 'bottom-left'] as const;

// На кнопке: только значок или значок с текстом.
export const widgetButtonContents = ['icon', 'text'] as const;

// Пределы чисел и длины текстов. В одном месте: их показывает и форма кабинета.
export const widgetSettingsLimits = {
  offsetPx: { min: 0, max: 200 },
  timerMinutes: { min: 1, max: 60 },
  buttonText: 30,
  title: 80,
  text: 300,
} as const;

const limits = widgetSettingsLimits;

function textSchema(max: number) {
  return z
    .string({ error: 'Введите текст' })
    .trim()
    .min(1, { error: 'Введите текст' })
    .max(max, { error: `Не длиннее ${max} символов` });
}

function integerSchema(range: { min: number; max: number }, unit: string) {
  const error = `Целое число от ${range.min} до ${range.max} ${unit}`;
  return z.number({ error }).int({ error }).min(range.min, { error }).max(range.max, { error });
}

const switchSchema = z.boolean({ error: 'Включено или выключено' });

export const widgetSettingsSchema = z.object({
  style: z.enum(widgetStyles, { error: 'Выберите стиль из списка' }),
  // Кнопка и окно выбора мессенджера (ТЗ 7.1).
  button: z.object({
    corner: z.enum(widgetCorners, { error: 'Выберите угол: справа или слева внизу' }),
    // Отступ от края экрана сбоку и снизу.
    offsetX: integerSchema(limits.offsetPx, 'пикселей'),
    offsetY: integerSchema(limits.offsetPx, 'пикселей'),
    // Только #RRGGBB: значение попадёт в стили виджета, другие записи цвета не нужны.
    color: z
      .string()
      .regex(/^#[0-9A-Fa-f]{6}$/, { error: 'Цвет в виде #RRGGBB, например #2563EB' }),
    content: z.enum(widgetButtonContents, { error: 'Выберите: значок или текст' }),
    // Текст на кнопке, если выбран вид «текст».
    text: textSchema(limits.buttonText),
    showOnDesktop: switchSchema,
    showOnMobile: switchSchema,
  }),
  chooser: z.object({
    title: textSchema(limits.title),
    text: textSchema(limits.text),
  }),
  // Окно по таймеру (ТЗ 7.2): минуты с начала визита.
  timerPopup: z.object({
    enabled: switchSchema,
    minutes: integerSchema(limits.timerMinutes, 'минут'),
    title: textSchema(limits.title),
    text: textSchema(limits.text),
  }),
  // Окно при уходе (ТЗ 7.3). На телефоне способ «быстрая прокрутка вверх» (ТЗ 14.1, до В-10).
  exitPopup: z.object({
    enabled: switchSchema,
    title: textSchema(limits.title),
    text: textSchema(limits.text),
    mobileFastScrollUp: switchSchema,
  }),
});

export type WidgetSettings = z.infer<typeof widgetSettingsSchema>;

// Настройки нового сайта. Единственное место со значениями по умолчанию.
// Тексты и цвет из макета «Строгий» (docs/design/widget-mockups.html).
export const defaultWidgetSettings: WidgetSettings = {
  style: 'strict',
  button: {
    corner: 'bottom-right',
    offsetX: 20,
    offsetY: 20,
    color: '#2563EB',
    content: 'icon',
    text: 'Написать нам',
    showOnDesktop: true,
    showOnMobile: true,
  },
  chooser: {
    title: 'Напишите нам',
    text: 'Выберите, где вам удобнее. Ответим прямо там.',
  },
  timerPopup: {
    enabled: false,
    minutes: 1,
    title: 'Остались вопросы?',
    text: 'Напишите нам в мессенджер: поможем выбрать и ответим на любой вопрос.',
  },
  exitPopup: {
    enabled: false,
    title: 'Уже уходите?',
    text: 'Напишите нам в мессенджер, ответим на любой вопрос.',
    mobileFastScrollUp: true,
  },
};

export const widgetSettingsResponseSchema = z.object({ settings: widgetSettingsSchema });
export const saveWidgetSettingsRequestSchema = z.object({ settings: widgetSettingsSchema });
