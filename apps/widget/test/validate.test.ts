import { describe, expect, it } from 'vitest';
import * as shared from '@saas/shared';
import { defaultWidgetSettings } from '@saas/shared';
import * as widget from '../src/validate.ts';

// Проверка в скрипте (src/validate.ts) заменяет схемы Zod из packages/shared, чтобы
// сборка уложилась в 50 КБ. Здесь доказывается, что она не слабее: на одних и тех же
// значениях обе проверки дают одинаковый итог, а при успехе одинаковый результат.

const repeat = (length: number) => 'a'.repeat(length);

// Неверные и пограничные значения для полей разных видов.
const anyValues = [undefined, null, true, 0, '', [], {}, 'x'];
const textValues = (max: number) => [
  ...anyValues,
  ' ',
  '   \n ',
  repeat(1),
  repeat(max),
  repeat(max + 1),
  `  ${repeat(max)}  `,
  '<img src=x onerror=alert(1)>',
];
const intValues = (min: number, max: number) => [
  ...anyValues,
  min,
  max,
  min - 1,
  max + 1,
  1.5,
  -0,
  '10',
  Number.MAX_SAFE_INTEGER + 2,
];
const boolValues = [...anyValues, false, 'true', 1];

const limits = shared.widgetSettingsLimits;

// Путь поля в настройках и значения, которые туда подставляются.
const fieldCases: [string[], unknown[]][] = [
  [['style'], [...anyValues, 'strict', 'Strict', 'soft']],
  [
    ['button', 'corner'],
    [...anyValues, 'bottom-left', 'bottom-right', 'top-left'],
  ],
  [['button', 'offsetX'], intValues(limits.offsetPx.min, limits.offsetPx.max)],
  [['button', 'offsetY'], intValues(limits.offsetPx.min, limits.offsetPx.max)],
  [
    ['button', 'color'],
    [...anyValues, '#2563EB', '#2563eb', '#FFF', 'red', '#2563EB;', ' #2563EB', '#12345G'],
  ],
  [
    ['button', 'content'],
    [...anyValues, 'icon', 'text', 'image'],
  ],
  [['button', 'text'], textValues(limits.buttonText)],
  [['button', 'showOnDesktop'], boolValues],
  [['button', 'showOnMobile'], boolValues],
  [['chooser', 'title'], textValues(limits.title)],
  [['chooser', 'text'], textValues(limits.text)],
  [['timerPopup', 'enabled'], boolValues],
  [['timerPopup', 'minutes'], intValues(limits.timerMinutes.min, limits.timerMinutes.max)],
  [['timerPopup', 'title'], textValues(limits.title)],
  [['timerPopup', 'text'], textValues(limits.text)],
  [['exitPopup', 'enabled'], boolValues],
  [['exitPopup', 'title'], textValues(limits.title)],
  [['exitPopup', 'text'], textValues(limits.text)],
  [['exitPopup', 'mobileFastScrollUp'], boolValues],
  // Целые части настроек.
  [['button'], anyValues],
  [['chooser'], anyValues],
  [['timerPopup'], anyValues],
  [['exitPopup'], anyValues],
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function withField(path: string[], value: unknown): unknown {
  // Копия настроек: структура из вложенных объектов, поле меняется по пути.
  const settings: Record<string, unknown> = structuredClone(defaultWidgetSettings);
  let target = settings;
  for (const key of path.slice(0, -1)) {
    const next: unknown = target[key];
    if (!isRecord(next)) {
      throw new Error('неверный путь');
    }
    target = next;
  }
  const last = path[path.length - 1] ?? '';
  if (value === undefined) {
    delete target[last];
  } else {
    target[last] = value;
  }
  return settings;
}

function response(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    settings: defaultWidgetSettings,
    metrikaCounterId: '12345678',
    messengers: [{ platform: 'telegram', username: 'shop_bot' }],
    ...overrides,
  };
}

// Итог проверки shared (Zod) и скрипта на одном значении.
function bothParse(value: unknown) {
  const zod = shared.widgetPublicSettingsResponseSchema.safeParse(value);
  return { zod: zod.success ? zod.data : null, script: widget.parsePublicSettingsResponse(value) };
}

describe('настройки: проверка скрипта совпадает со схемой shared', () => {
  it('каждое поле настроек на верных и неверных значениях', () => {
    let accepted = 0;
    let rejected = 0;
    for (const [path, values] of fieldCases) {
      for (const value of values) {
        const result = bothParse(response({ settings: withField(path, value) }));
        expect(result.script, `${path.join('.')} = ${JSON.stringify(value)}`).toEqual(result.zod);
        if (result.zod === null) {
          rejected += 1;
        } else {
          accepted += 1;
        }
      }
    }
    // Набор проверяет обе стороны: есть и принятые, и отклонённые значения.
    expect(accepted).toBeGreaterThan(30);
    expect(rejected).toBeGreaterThan(100);
  });

  it('верхний уровень ответа: счётчик, мессенджеры, лишние поля', () => {
    const cases: Record<string, unknown>[] = [
      {},
      { metrikaCounterId: null },
      { metrikaCounterId: 12345 },
      { metrikaCounterId: undefined },
      { messengers: [] },
      { messengers: [{ platform: 'telegram' }] },
      { messengers: [{ platform: 'max' }] },
      { messengers: [{ platform: 'whatsapp' }] },
      { messengers: [{ platform: 'telegram', username: 'bad name' }] },
      { messengers: [{ platform: 'telegram', username: 'abcd' }] },
      { messengers: [{ platform: 'telegram', username: repeat(32) }] },
      { messengers: [{ platform: 'telegram', username: repeat(33) }] },
      { messengers: [{ platform: 'telegram', username: null }] },
      { messengers: [{ platform: 'telegram', username: 'shop_bot', url: 'https://x' }] },
      { messengers: {} },
      { messengers: null },
      { settings: null },
      { extra: 'лишнее поле' },
    ];
    for (const overrides of cases) {
      const result = bothParse(response(overrides));
      expect(result.script, JSON.stringify(overrides)).toEqual(result.zod);
    }
    for (const value of [null, [], 'строка', 5]) {
      expect(bothParse(value)).toEqual({ zod: null, script: null });
    }
  });
});

describe('ответ визита и ключ сайта: как в shared', () => {
  it('код визита', () => {
    for (const code of [
      'A'.repeat(16),
      'Ab3'.repeat(5) + 'x',
      'A'.repeat(15),
      'A'.repeat(17),
      'A'.repeat(15) + '_',
      7,
      null,
    ]) {
      const zod = shared.createVisitResponseSchema.safeParse({ code });
      expect(widget.parseVisitCode({ code })).toBe(zod.success ? zod.data.code : null);
    }
    expect(widget.parseVisitCode(null)).toBeNull();
  });

  it('ключ сайта', () => {
    for (const key of [
      'A'.repeat(24),
      'A'.repeat(23),
      'A'.repeat(25),
      'A'.repeat(23) + '-',
      '',
      5,
    ]) {
      expect(widget.parseSiteKey(key) !== null).toBe(shared.siteKeySchema.safeParse(key).success);
    }
  });
});

describe('значения, повторённые из shared', () => {
  it('перечисления и пределы совпадают', () => {
    expect(widget.widgetStyles).toEqual(shared.widgetStyles);
    expect(widget.widgetCorners).toEqual(shared.widgetCorners);
    expect(widget.widgetButtonContents).toEqual(shared.widgetButtonContents);
    expect(widget.messengerPlatforms).toEqual(shared.messengerPlatforms);
    expect(widget.widgetSettingsLimits).toEqual(shared.widgetSettingsLimits);
    expect(widget.widgetApiLimits).toEqual(shared.widgetApiLimits);
  });
});
