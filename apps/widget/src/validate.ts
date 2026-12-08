import type { WidgetPublicSettingsResponse } from '@saas/shared';

// Проверка внешних данных в скрипте виджета: ответов сервера и значений из localStorage.
//
// Почему не Zod: с Zod сборка весит 54,6 КБ в gzip, больше предела 50 КБ (ТЗ 7.1):
// Zod целиком попадает в сборку, даже если нужны две схемы. Поэтому здесь своя короткая
// проверка той же формы, что у схем packages/shared (widgetPublicSettingsResponseSchema,
// createVisitResponseSchema, siteKeySchema, widgetApiLimits). Что она не слабее схем,
// доказывает test/validate.test.ts: обе проверки прогоняются на одних и тех же
// верных и неверных значениях и должны совпасть. Поменяли схему в shared: тест упадёт,
// пока здесь не поправят так же.
//
// Значения ниже повторяют packages/shared (тест сверяет их): импорт значений из shared
// потянул бы Zod в сборку, а импорт типов ничего не добавляет.

export const widgetStyles = ['strict'] as const;
export const widgetCorners = ['bottom-right', 'bottom-left'] as const;
export const widgetButtonContents = ['icon', 'text'] as const;
export const messengerPlatforms = ['telegram', 'max'] as const;

export const widgetSettingsLimits = {
  offsetPx: { min: 0, max: 200 },
  timerMinutes: { min: 1, max: 60 },
  buttonText: 30,
  title: 80,
  text: 300,
} as const;

export const widgetApiLimits = { url: 2048, utm: 256, yclid: 64, clientId: 40 } as const;

export const siteKeyPattern = /^[A-Za-z0-9]{24}$/;
export const visitCodePattern = /^[A-Za-z0-9]{16}$/;
export const botUsernamePattern = /^[A-Za-z0-9_]{5,32}$/;
export const colorPattern = /^#[0-9A-Fa-f]{6}$/;

// Проверка значения: проверенное (и, как у Zod, обрезанное trim) значение или INVALID.
const INVALID = Symbol('invalid');
type Check<T> = (value: unknown) => T | typeof INVALID;
type Checked<C> = C extends Check<infer T> ? T : never;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const boolean: Check<boolean> = (value) => (typeof value === 'boolean' ? value : INVALID);

export const finiteNumber: Check<number> = (value) =>
  typeof value === 'number' && Number.isFinite(value) ? value : INVALID;

export const anyString: Check<string> = (value) => (typeof value === 'string' ? value : INVALID);

function integer(range: { min: number; max: number }): Check<number> {
  return (value) =>
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= range.min &&
    value <= range.max
      ? value
      : INVALID;
}

// Текст как textSchema в shared: обрезать пробелы, затем от 1 до max символов.
function text(max: number): Check<string> {
  return (value) => {
    if (typeof value !== 'string') {
      return INVALID;
    }
    const trimmed = value.trim();
    return trimmed.length >= 1 && trimmed.length <= max ? trimmed : INVALID;
  };
}

function matching(pattern: RegExp): Check<string> {
  return (value) => (typeof value === 'string' && pattern.test(value) ? value : INVALID);
}

function oneOf<T extends string>(values: readonly T[]): Check<T> {
  return (value) => values.find((item) => item === value) ?? INVALID;
}

function nullable<T>(check: Check<T>): Check<T | null> {
  return (value) => (value === null ? null : check(value));
}

function array<T>(check: Check<T>): Check<T[]> {
  return (value) => {
    if (!Array.isArray(value)) {
      return INVALID;
    }
    const result: T[] = [];
    for (const item of value) {
      const checked = check(item);
      if (checked === INVALID) {
        return INVALID;
      }
      result.push(checked);
    }
    return result;
  };
}

// Объект с обязательными полями. Лишние поля отбрасываются, как у z.object.
export function object<Shape extends Record<string, Check<unknown>>>(
  shape: Shape,
): Check<{ [Key in keyof Shape]: Checked<Shape[Key]> }> {
  return (value) => {
    if (!isRecord(value)) {
      return INVALID;
    }
    const result: Record<string, unknown> = {};
    for (const [key, check] of Object.entries(shape)) {
      const checked = check(value[key]);
      if (checked === INVALID) {
        return INVALID;
      }
      result[key] = checked;
    }
    // Каждое поле shape проверено выше, поэтому форма результата верная.
    return result as { [Key in keyof Shape]: Checked<Shape[Key]> };
  };
}

// Мессенджер: платформа и необязательное имя бота. Без имени поля нет вовсе (как у Zod).
const messenger: Check<WidgetPublicSettingsResponse['messengers'][number]> = (value) => {
  const base = object({ platform: oneOf(messengerPlatforms) })(value);
  if (base === INVALID || !isRecord(value)) {
    return INVALID;
  }
  if (value['username'] === undefined) {
    return base;
  }
  const username = matching(botUsernamePattern)(value['username']);
  return username === INVALID ? INVALID : { ...base, username };
};

const limits = widgetSettingsLimits;

const settings = object({
  style: oneOf(widgetStyles),
  button: object({
    corner: oneOf(widgetCorners),
    offsetX: integer(limits.offsetPx),
    offsetY: integer(limits.offsetPx),
    color: matching(colorPattern),
    content: oneOf(widgetButtonContents),
    text: text(limits.buttonText),
    showOnDesktop: boolean,
    showOnMobile: boolean,
  }),
  chooser: object({ title: text(limits.title), text: text(limits.text) }),
  timerPopup: object({
    enabled: boolean,
    minutes: integer(limits.timerMinutes),
    title: text(limits.title),
    text: text(limits.text),
  }),
  exitPopup: object({
    enabled: boolean,
    title: text(limits.title),
    text: text(limits.text),
    mobileFastScrollUp: boolean,
  }),
});

const publicSettingsResponse: Check<WidgetPublicSettingsResponse> = object({
  settings,
  metrikaCounterId: nullable(anyString),
  messengers: array(messenger),
});

const visitResponse = object({ code: matching(visitCodePattern) });

// Значение или null: так удобнее вызывающему коду.
function orNull<T>(check: Check<T>, value: unknown): T | null {
  const checked = check(value);
  return checked === INVALID ? null : checked;
}

export function parsePublicSettingsResponse(value: unknown): WidgetPublicSettingsResponse | null {
  return orNull(publicSettingsResponse, value);
}

export function parseVisitCode(value: unknown): string | null {
  return orNull(visitResponse, value)?.code ?? null;
}

export function parseSiteKey(value: unknown): string | null {
  return orNull(matching(siteKeyPattern), value);
}

export function parseWith<T>(check: Check<T>, value: unknown): T | null {
  return orNull(check, value);
}
