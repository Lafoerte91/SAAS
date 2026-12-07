import { describe, expect, it } from 'vitest';
import {
  createVisitRequestSchema,
  createVisitResponseSchema,
  defaultWidgetSettings,
  messengerPlatforms,
  widgetApiLimits,
  widgetEventRequestSchema,
  widgetEventTypes,
  widgetPublicSettingsResponseSchema,
} from '../src/index.ts';

// TASK-022, tester: схемы публичных адресов виджета на пределах длины, опасные схемы
// адресов, ClientID, мессенджеры, ответы.

const base = { platform: 'telegram', pageUrl: 'https://site.ru/' };

const accepts = (change: Record<string, unknown>) =>
  createVisitRequestSchema.safeParse({ ...base, ...change }).success;

const urlOfLength = (length: number) => {
  const prefix = 'https://site.ru/';
  return `${prefix}${'a'.repeat(length - prefix.length)}`;
};

describe('пределы длины полей визита: ровно на пределе да, +1 нет', () => {
  it('пределы те, что записаны в задаче', () => {
    expect(widgetApiLimits).toEqual({ url: 2048, utm: 256, yclid: 64, clientId: 40 });
  });

  it.each(['utmSource', 'utmMedium', 'utmCampaign', 'utmContent', 'utmTerm'])(
    '%s: 256 да, 257 нет',
    (field) => {
      expect(accepts({ [field]: 'x'.repeat(widgetApiLimits.utm) })).toBe(true);
      expect(accepts({ [field]: 'x'.repeat(widgetApiLimits.utm + 1) })).toBe(false);
    },
  );

  it('utm: длина считается после обрезки пробелов', () => {
    const parsed = createVisitRequestSchema.parse({
      ...base,
      utmSource: `  ${'x'.repeat(widgetApiLimits.utm)}  `,
    });
    expect(parsed.utmSource).toBe('x'.repeat(widgetApiLimits.utm));
  });

  it('yclid: 64 да, 65 нет', () => {
    expect(accepts({ yclid: '1'.repeat(widgetApiLimits.yclid) })).toBe(true);
    expect(accepts({ yclid: '1'.repeat(widgetApiLimits.yclid + 1) })).toBe(false);
  });

  it('ClientID: 1 и 40 цифр да, 41 нет', () => {
    expect(accepts({ clientId: '7' })).toBe(true);
    expect(accepts({ clientId: '1'.repeat(widgetApiLimits.clientId) })).toBe(true);
    expect(accepts({ clientId: '1'.repeat(widgetApiLimits.clientId + 1) })).toBe(false);
  });

  it.each(['pageUrl', 'landingUrl', 'referrer'])('%s: 2048 да, 2049 нет', (field) => {
    expect(accepts({ [field]: urlOfLength(widgetApiLimits.url) })).toBe(true);
    expect(accepts({ [field]: urlOfLength(widgetApiLimits.url + 1) })).toBe(false);
  });
});

describe('адреса визита: только http и https', () => {
  it.each([
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'javascript://site.ru/%0Aalert(1)',
    ' javascript:alert(1)',
    '\tjavascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:text/html;base64,PHNjcmlwdD4=',
    'file:///etc/passwd',
    'file://c:/windows/win.ini',
    'vbscript:msgbox(1)',
    'blob:https://site.ru/uuid',
    'ftp://site.ru/',
    'ws://site.ru/',
    'mailto:a@site.ru',
    'tel:+79990000000',
    'about:blank',
    '//site.ru/page',
    '/page',
    'site.ru',
    'https://',
    'https:site.ru',
  ])('%s: отклоняется во всех адресных полях', (url) => {
    expect(accepts({ pageUrl: url })).toBe(false);
    expect(accepts({ landingUrl: url })).toBe(false);
    expect(accepts({ referrer: url })).toBe(false);
  });

  it.each([
    'https://site.ru/',
    'http://site.ru/',
    'https://shop.site.ru/path?utm_source=a&b=c#hash',
    'https://xn--80aswg.xn--p1ai/',
    'https://site.ru:8443/page',
  ])('%s: принимается', (url) => {
    expect(accepts({ pageUrl: url, landingUrl: url, referrer: url })).toBe(true);
  });

  it('referrer и landingUrl необязательны, pageUrl обязателен', () => {
    expect(accepts({ referrer: null, landingUrl: '' })).toBe(true);
    expect(createVisitRequestSchema.safeParse({ platform: 'max' }).success).toBe(false);
    expect(accepts({ pageUrl: null })).toBe(false);
  });
});

describe('ClientID и мессенджер', () => {
  it.each(['abc', '123abc', 'a123', '1.5', '-1', '+1', ' 1', '1 ', '１２３', '0x1f', '1e5'])(
    'ClientID %s: отклоняется',
    (clientId) => {
      expect(accepts({ clientId })).toBe(false);
    },
  );

  it.each([123, true, {}, []])('ClientID не строкой (%s): отклоняется', (clientId) => {
    expect(accepts({ clientId })).toBe(false);
  });

  it('мессенджеры только telegram и max', () => {
    expect(messengerPlatforms).toEqual(['telegram', 'max']);
    for (const platform of messengerPlatforms) {
      expect(accepts({ platform })).toBe(true);
    }
  });

  it.each(['Telegram', 'MAX', 'tg', 'whatsapp', 'vk', '', null, 1, ['telegram']])(
    'мессенджер %s: отклоняется',
    (platform) => {
      expect(accepts({ platform })).toBe(false);
    },
  );
});

describe('лишние и опасные поля', () => {
  it('__proto__ и constructor из JSON.parse не попадают в результат и не меняют прототип', () => {
    const raw: unknown = JSON.parse(
      '{"platform":"max","pageUrl":"https://site.ru/","__proto__":{"utmSource":"evil","polluted":1},"constructor":{"prototype":{"polluted":1}}}',
    );
    const parsed = createVisitRequestSchema.parse(raw);
    expect(parsed.utmSource).toBeNull();
    expect(Object.keys(parsed)).not.toContain('__proto__');
    expect(Object.keys(parsed)).not.toContain('constructor');
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('событие: лишние поля отбрасываются, вид из __proto__ не подхватывается', () => {
    const raw: unknown = JSON.parse('{"__proto__":{"type":"open"}}');
    expect(widgetEventRequestSchema.safeParse(raw).success).toBe(false);
    expect(widgetEventRequestSchema.parse({ type: 'open', count: 100 })).toEqual({ type: 'open' });
  });

  it('виды событий ровно три, load среди них нет', () => {
    expect(widgetEventTypes).toEqual(['open', 'timer_show', 'exit_show']);
  });

  it.each([null, undefined, 'open', [], 1])('событие %s вместо объекта: отклоняется', (body) => {
    expect(widgetEventRequestSchema.safeParse(body).success).toBe(false);
  });

  it.each([null, undefined, 'x', [], 1])('визит %s вместо объекта: отклоняется', (body) => {
    expect(createVisitRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe('ответы', () => {
  it('код визита: ровно 16 символов A-Z a-z 0-9', () => {
    expect(createVisitResponseSchema.safeParse({ code: 'A'.repeat(16) }).success).toBe(true);
    expect(createVisitResponseSchema.safeParse({ code: 'A'.repeat(15) }).success).toBe(false);
    expect(createVisitResponseSchema.safeParse({ code: 'A'.repeat(17) }).success).toBe(false);
    expect(createVisitResponseSchema.safeParse({ code: `${'A'.repeat(15)}-` }).success).toBe(false);
  });

  it('ответ визита с будущим полем ссылки остаётся верным для старого скрипта', () => {
    const parsed = createVisitResponseSchema.parse({
      code: 'A'.repeat(16),
      botUrl: 'https://t.me/bot?start=x',
    });
    expect(parsed).toEqual({ code: 'A'.repeat(16) });
  });

  it('настройки: мессенджер с будущими полями остаётся верным, неизвестная платформа нет', () => {
    const withExtra = widgetPublicSettingsResponseSchema.safeParse({
      settings: defaultWidgetSettings,
      metrikaCounterId: null,
      messengers: [{ platform: 'max', url: 'https://max.ru/bot' }],
    });
    const unknown = widgetPublicSettingsResponseSchema.safeParse({
      settings: defaultWidgetSettings,
      metrikaCounterId: null,
      messengers: [{ platform: 'whatsapp' }],
    });
    expect(withExtra.success).toBe(true);
    expect(unknown.success).toBe(false);
  });
});
