import { describe, expect, it } from 'vitest';
import {
  createSiteRequestSchema,
  defaultWidgetSettings,
  metrikaCounterIdSchema,
  saveWidgetSettingsRequestSchema,
  siteDomainSchema,
  updateSiteRequestSchema,
  widgetSettingsSchema,
  type WidgetSettings,
} from '../src/index.ts';

// TASK-021, tester: граничные случаи схемы домена, счётчика и настроек виджета.

const asciiHostname = /^[a-z0-9.-]+$/;

describe('siteDomainSchema: регистр, IDN, пробелы', () => {
  it.each([
    ['SiTe.Ru', 'site.ru'],
    ['\tsite.ru\n', 'site.ru'],
    [' site.ru ', 'site.ru'],
    ['XN--E1AFMKFD.XN--P1AI', 'xn--e1afmkfd.xn--p1ai'],
    ['ПРИМЕР.РФ', 'xn--e1afmkfd.xn--p1ai'],
    ['faß.de', 'xn--fa-hia.de'],
    ['münchen.de', 'xn--mnchen-3ya.de'],
    ['sub.пример.рф', 'sub.xn--e1afmkfd.xn--p1ai'],
    ['a.b.c.d.site.ru', 'a.b.c.d.site.ru'],
    ['1site.ru', '1site.ru'],
    ['site.xn--p1ai', 'site.xn--p1ai'],
  ])('%j -> %s', (input, expected) => {
    expect(siteDomainSchema.parse(input)).toBe(expected);
  });

  it.each([
    ['U+3002 ideographic full stop', 'site。ru'],
    ['U+FF0E fullwidth full stop', 'site．ru'],
    ['U+FF61 halfwidth ideographic full stop', 'site｡ru'],
    ['полноширинные буквы', 'ｓｉｔｅ.ru'],
  ])('юникодная точка или буквы (%s) сводятся к site.ru', (_name, input) => {
    expect(siteDomainSchema.parse(input)).toBe('site.ru');
  });

  it.each([
    'site.ru。',
    '。site.ru',
    'site。。ru',
    'site․ru',
    'site.ru\u0000',
    'si\nte.ru',
    'si\tte.ru',
    'si te.ru',
    'my_site.ru',
    '_dmarc.site.ru',
    'site.ru:443',
    'site.ru:',
    '//site.ru',
    'http:site.ru',
    'user@site.ru',
    'user:pass@site.ru',
    '@site.ru',
    '[2001:db8::1]',
    '[::ffff:127.0.0.1]',
    '2001:db8::1',
    '10.0.0.1',
    '0x7f.1',
    'site.123',
    'xn--zz.ru',
    'site..ru',
    'site.ru..',
    '.',
    '..',
    'site.-ru',
    'site.r_u',
    "site.ru'",
    'site.ru"',
    'site.ru<script>',
    'site.ru;',
    'site,ru',
    'site.ru/',
    'site.ru\\',
  ])('%j: отклоняется', (input) => {
    const result = siteDomainSchema.safeParse(input);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toMatch(/домен/i);
  });

  it('метка 63 символа принимается, 64 нет', () => {
    expect(siteDomainSchema.parse(`${'a'.repeat(63)}.ru`)).toBe(`${'a'.repeat(63)}.ru`);
    expect(siteDomainSchema.safeParse(`${'a'.repeat(64)}.ru`).success).toBe(false);
  });

  it('имя ровно 253 символа принимается, 254 нет', () => {
    const label = 'a'.repeat(63);
    // 63*3 + 3 точки = 192; + 'b'*58 + '.ru' (61) = 253.
    const exact = `${label}.${label}.${label}.${'b'.repeat(58)}.ru`;
    expect(exact).toHaveLength(253);
    expect(siteDomainSchema.parse(exact)).toBe(exact);
    const over = `${label}.${label}.${label}.${'b'.repeat(59)}.ru`;
    expect(over).toHaveLength(254);
    expect(siteDomainSchema.safeParse(over).success).toBe(false);
  });

  it('кириллическая метка, которая в punycode длиннее 63 символов: отклоняется', () => {
    // 60 кириллических букв: в punycode больше 63 символов.
    expect(siteDomainSchema.safeParse(`${'ж'.repeat(60)}.рф`).success).toBe(false);
  });

  it('результат всегда ASCII в нижнем регистре', () => {
    for (const input of ['Пример.РФ', 'site。ru', 'WWW.SITE.RU', '😀.ru', 'exаmple.com']) {
      const parsed = siteDomainSchema.safeParse(input);
      if (parsed.success) {
        expect(parsed.data).toMatch(asciiHostname);
      }
    }
  });

  it.each([undefined, 1, true, {}, [], ['site.ru']])('не строка %j: отклоняется', (input) => {
    expect(siteDomainSchema.safeParse(input).success).toBe(false);
  });

  it('строка на пределе ввода (300) с пробелами по краям всё равно разбирается после обрезки', () => {
    const padded = `${' '.repeat(100)}site.ru${' '.repeat(100)}`;
    expect(siteDomainSchema.parse(padded)).toBe('site.ru');
  });
});

describe('metrikaCounterIdSchema: границы', () => {
  it('12 цифр принимаются, 13 нет; одна цифра принимается; ведущие нули сохраняются', () => {
    expect(metrikaCounterIdSchema.parse('1'.repeat(12))).toBe('1'.repeat(12));
    expect(metrikaCounterIdSchema.safeParse('1'.repeat(13)).success).toBe(false);
    expect(metrikaCounterIdSchema.parse('7')).toBe('7');
    expect(metrikaCounterIdSchema.parse('0012')).toBe('0012');
  });

  it.each(['   ', '\t'])('только пробелы %j: пусто (null)', (input) => {
    expect(metrikaCounterIdSchema.parse(input)).toBeNull();
  });

  it.each(['1e5', '+123', '０１２', '12\n34', undefined, true, []])('%j: отклоняется', (input) => {
    expect(metrikaCounterIdSchema.safeParse(input).success).toBe(false);
  });
});

describe('запросы сайта: лишние поля не проходят дальше схемы', () => {
  it('createSiteRequestSchema отбрасывает siteKey, id, accountId', () => {
    const parsed = createSiteRequestSchema.parse({
      domain: 'site.ru',
      siteKey: 'A'.repeat(24),
      id: 'x',
      accountId: 'y',
    });
    expect(parsed).toEqual({ domain: 'site.ru', metrikaCounterId: null });
  });

  it('updateSiteRequestSchema отбрасывает siteKey и site_key, счётчик обязателен', () => {
    expect(
      updateSiteRequestSchema.parse({
        domain: 'site.ru',
        metrikaCounterId: '',
        siteKey: 'A'.repeat(24),
        site_key: 'B'.repeat(24),
      }),
    ).toEqual({ domain: 'site.ru', metrikaCounterId: null });
    expect(updateSiteRequestSchema.safeParse({ domain: 'site.ru' }).success).toBe(false);
  });
});

function withChange(change: (settings: Record<string, Record<string, unknown>>) => void): unknown {
  const settings = structuredClone(defaultWidgetSettings) as unknown as Record<
    string,
    Record<string, unknown>
  >;
  change(settings);
  return settings;
}

function issuePaths(value: unknown): string[] {
  const result = widgetSettingsSchema.safeParse(value);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
}

function group(settings: Record<string, Record<string, unknown>>, name: string) {
  return settings[name] ?? {};
}

describe('widgetSettingsSchema: лишние поля, типы, границы', () => {
  it('лишние поля на всех уровнях отбрасываются', () => {
    const parsed = widgetSettingsSchema.parse(
      withChange((s) => {
        Object.assign(s, { extra: 1, __proto_like: 'x' });
        group(s, 'button')['onclick'] = 'alert(1)';
        group(s, 'chooser')['html'] = '<b>';
        group(s, 'timerPopup')['seconds'] = 5;
        group(s, 'exitPopup')['style'] = 'x';
      }),
    );
    expect(parsed).toEqual(defaultWidgetSettings);
  });

  it('ключ __proto__ из JSON не меняет прототип результата', () => {
    const raw = JSON.parse(
      JSON.stringify(defaultWidgetSettings).replace('{', '{"__proto__":{"polluted":true},'),
    ) as unknown;
    const parsed = widgetSettingsSchema.parse(raw) as WidgetSettings & { polluted?: unknown };
    expect(parsed.polluted).toBeUndefined();
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it.each([
    ['button', 'offsetX', '20'],
    ['button', 'offsetX', null],
    ['button', 'offsetX', Number.POSITIVE_INFINITY],
    ['button', 'offsetY', -0.5],
    ['button', 'color', 0x2563eb],
    ['button', 'text', 123],
    ['button', 'showOnDesktop', 'true'],
    ['button', 'showOnMobile', 0],
    ['chooser', 'title', null],
    ['chooser', 'text', ['a']],
    ['timerPopup', 'minutes', '5'],
    ['timerPopup', 'minutes', 0],
    ['timerPopup', 'minutes', 61],
    ['timerPopup', 'enabled', null],
    ['exitPopup', 'enabled', 'false'],
    ['exitPopup', 'text', {}],
  ])('%s.%s = %j: ошибка у этого поля', (groupName, key, value) => {
    expect(issuePaths(withChange((s) => (group(s, groupName)[key] = value)))).toEqual([
      `${groupName}.${key}`,
    ]);
  });

  it.each(['button', 'chooser', 'timerPopup', 'exitPopup'])(
    'группа %s отсутствует: ошибка',
    (name) => {
      const value = withChange((s) => delete s[name]);
      expect(issuePaths(value)).toEqual([name]);
    },
  );

  it('пропущенное поле внутри группы: ошибка у поля', () => {
    expect(issuePaths(withChange((s) => delete group(s, 'button')['color']))).toEqual([
      'button.color',
    ]);
  });

  it('отступы 0 и 200, минуты 1 и 60 на границах принимаются', () => {
    const value = withChange((s) => {
      group(s, 'button')['offsetX'] = 0;
      group(s, 'button')['offsetY'] = 200;
      group(s, 'timerPopup')['minutes'] = 1;
    });
    expect(widgetSettingsSchema.safeParse(value).success).toBe(true);
    const sixty = withChange((s) => (group(s, 'timerPopup')['minutes'] = 60));
    expect(widgetSettingsSchema.safeParse(sixty).success).toBe(true);
  });

  it.each(['#FFF', 'red', '#GGGGGG', '#2563eb ', ' #2563eb', '#2563E', 'transparent', ''])(
    'цвет %j: отклоняется',
    (color) => {
      expect(issuePaths(withChange((s) => (group(s, 'button')['color'] = color)))).toEqual([
        'button.color',
      ]);
    },
  );

  it.each(['#ffffff', '#000000', '#AbCdEf'])('цвет %s: принимается как есть', (color) => {
    const parsed = widgetSettingsSchema.parse(
      withChange((s) => (group(s, 'button')['color'] = color)),
    );
    expect(parsed.button.color).toBe(color);
  });

  it.each([
    ['button', 'text', 30],
    ['chooser', 'title', 80],
    ['chooser', 'text', 300],
    ['timerPopup', 'title', 80],
    ['timerPopup', 'text', 300],
    ['exitPopup', 'title', 80],
    ['exitPopup', 'text', 300],
  ])('%s.%s: %i символов можно, на один больше нельзя', (groupName, key, max) => {
    const ok = withChange((s) => (group(s, groupName)[key] = 'я'.repeat(max)));
    expect(widgetSettingsSchema.safeParse(ok).success).toBe(true);
    const over = withChange((s) => (group(s, groupName)[key] = 'я'.repeat(max + 1)));
    expect(issuePaths(over)).toEqual([`${groupName}.${key}`]);
  });

  it('предел считается после обрезки пробелов по краям', () => {
    const padded = withChange((s) => (group(s, 'button')['text'] = `  ${'я'.repeat(30)}  `));
    expect(widgetSettingsSchema.parse(padded).button.text).toBe('я'.repeat(30));
  });

  it('<script> и разметка в тексте сохраняются как есть (текстом)', () => {
    const script = '<script>alert(1)</script>';
    const parsed = widgetSettingsSchema.parse(
      withChange((s) => {
        group(s, 'chooser')['text'] = script;
        group(s, 'exitPopup')['title'] = '"><img src=x onerror=alert(1)>';
      }),
    );
    expect(parsed.chooser.text).toBe(script);
    expect(parsed.exitPopup.title).toBe('"><img src=x onerror=alert(1)>');
  });

  it('стиль: другие значения и другой регистр отклоняются', () => {
    for (const style of ['Strict', 'STRICT', '', null]) {
      expect(issuePaths(withChange((s) => Object.assign(s, { style })))).toEqual(['style']);
    }
  });

  it('saveWidgetSettingsRequestSchema: без settings и с settings не объектом отклоняется', () => {
    expect(saveWidgetSettingsRequestSchema.safeParse({}).success).toBe(false);
    expect(saveWidgetSettingsRequestSchema.safeParse({ settings: [] }).success).toBe(false);
    expect(saveWidgetSettingsRequestSchema.safeParse(null).success).toBe(false);
    expect(
      saveWidgetSettingsRequestSchema.parse({ settings: defaultWidgetSettings, extra: 1 }),
    ).toEqual({ settings: defaultWidgetSettings });
  });

  it('значения по умолчанию не меняются при разборе (схема не мутирует вход)', () => {
    const before = JSON.stringify(defaultWidgetSettings);
    widgetSettingsSchema.parse(defaultWidgetSettings);
    expect(JSON.stringify(defaultWidgetSettings)).toBe(before);
  });
});
