import { describe, expect, it } from 'vitest';
import {
  defaultWidgetSettings,
  widgetSettingsLimits,
  widgetSettingsSchema,
  widgetStyles,
  type WidgetSettings,
} from '../src/index.ts';

// TASK-021: схема настроек виджета (ТЗ 7.1–7.3, 14.1).

// Копия настроек по умолчанию с изменением одного поля.
function withChange(change: (settings: WidgetSettings) => void): unknown {
  const settings = structuredClone(defaultWidgetSettings);
  change(settings);
  return settings;
}

function issuePaths(value: unknown): string[] {
  const result = widgetSettingsSchema.safeParse(value);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
}

describe('настройки виджета по умолчанию', () => {
  it('проходят схему', () => {
    expect(widgetSettingsSchema.parse(defaultWidgetSettings)).toEqual(defaultWidgetSettings);
  });

  it('стиль «Строгий», справа внизу, окна выключены, быстрая прокрутка вверх на телефоне включена', () => {
    expect(defaultWidgetSettings.style).toBe('strict');
    expect(defaultWidgetSettings.button.corner).toBe('bottom-right');
    expect(defaultWidgetSettings.button.showOnDesktop).toBe(true);
    expect(defaultWidgetSettings.button.showOnMobile).toBe(true);
    expect(defaultWidgetSettings.timerPopup.enabled).toBe(false);
    expect(defaultWidgetSettings.exitPopup.enabled).toBe(false);
    expect(defaultWidgetSettings.exitPopup.mobileFastScrollUp).toBe(true);
  });

  it('стиль: перечисление, пока одно значение strict', () => {
    expect(widgetStyles).toEqual(['strict']);
    expect(issuePaths(withChange((s) => Object.assign(s, { style: 'soft' })))).toEqual(['style']);
  });
});

describe('проверка полей', () => {
  it('угол только справа или слева внизу', () => {
    const left = withChange((s) => (s.button.corner = 'bottom-left'));
    expect(widgetSettingsSchema.safeParse(left).success).toBe(true);
    const top = withChange((s) => Object.assign(s.button, { corner: 'top-left' }));
    expect(issuePaths(top)).toEqual(['button.corner']);
  });

  it('отступы: целые пиксели в пределах', () => {
    const { min, max } = widgetSettingsLimits.offsetPx;
    for (const value of [min, max]) {
      expect(
        widgetSettingsSchema.safeParse(withChange((s) => (s.button.offsetX = value))).success,
      ).toBe(true);
    }
    for (const value of [min - 1, max + 1, 10.5, Number.NaN]) {
      expect(issuePaths(withChange((s) => (s.button.offsetY = value)))).toEqual(['button.offsetY']);
    }
  });

  it('цвет только #RRGGBB', () => {
    for (const ok of ['#2563EB', '#00ff7a']) {
      expect(widgetSettingsSchema.safeParse(withChange((s) => (s.button.color = ok))).success).toBe(
        true,
      );
    }
    for (const bad of ['2563EB', '#256', '#2563EBFF', 'red', '#GGGGGG', 'url(x)', '#2563EB;']) {
      expect(issuePaths(withChange((s) => (s.button.color = bad)))).toEqual(['button.color']);
    }
  });

  it('на кнопке иконка или текст', () => {
    expect(
      widgetSettingsSchema.safeParse(withChange((s) => (s.button.content = 'text'))).success,
    ).toBe(true);
    expect(issuePaths(withChange((s) => Object.assign(s.button, { content: 'image' })))).toEqual([
      'button.content',
    ]);
  });

  it('минуты таймера: целое в пределах', () => {
    const { min, max } = widgetSettingsLimits.timerMinutes;
    expect(
      widgetSettingsSchema.safeParse(withChange((s) => (s.timerPopup.minutes = max))).success,
    ).toBe(true);
    for (const value of [min - 1, max + 1, 1.5]) {
      expect(issuePaths(withChange((s) => (s.timerPopup.minutes = value)))).toEqual([
        'timerPopup.minutes',
      ]);
    }
  });

  it('у всех текстов предел длины и они не пустые', () => {
    const tooLong = 'я'.repeat(1000);
    const cases: [string, (s: WidgetSettings, text: string) => void][] = [
      ['button.text', (s, t) => (s.button.text = t)],
      ['chooser.title', (s, t) => (s.chooser.title = t)],
      ['chooser.text', (s, t) => (s.chooser.text = t)],
      ['timerPopup.title', (s, t) => (s.timerPopup.title = t)],
      ['timerPopup.text', (s, t) => (s.timerPopup.text = t)],
      ['exitPopup.title', (s, t) => (s.exitPopup.title = t)],
      ['exitPopup.text', (s, t) => (s.exitPopup.text = t)],
    ];
    for (const [path, set] of cases) {
      expect(issuePaths(withChange((s) => set(s, tooLong))), path).toEqual([path]);
      expect(issuePaths(withChange((s) => set(s, '   '))), path).toEqual([path]);
    }
  });

  it('тексты обрезаются по краям', () => {
    const parsed = widgetSettingsSchema.parse(withChange((s) => (s.chooser.title = '  Привет  ')));
    expect(parsed.chooser.title).toBe('Привет');
  });

  it('переключатели только true / false', () => {
    expect(
      issuePaths(withChange((s) => Object.assign(s.exitPopup, { mobileFastScrollUp: 'yes' }))),
    ).toEqual(['exitPopup.mobileFastScrollUp']);
  });

  it('ошибки на русском', () => {
    const result = widgetSettingsSchema.safeParse(withChange((s) => (s.button.color = 'red')));
    expect(result.error?.issues[0]?.message).toMatch(/[а-я]/);
  });

  it('не объект: отклоняется', () => {
    expect(widgetSettingsSchema.safeParse(null).success).toBe(false);
    expect(widgetSettingsSchema.safeParse('x').success).toBe(false);
  });
});
