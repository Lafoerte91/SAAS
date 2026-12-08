import { describe, expect, it } from 'vitest';
import {
  createVisitRequestSchema,
  createVisitResponseSchema,
  defaultWidgetSettings,
  widgetApiLimits,
  widgetEventRequestSchema,
  widgetPublicSettingsResponseSchema,
} from '../src/index.ts';

// TASK-022: схемы публичных адресов виджета (настройки, события, визит).

const validVisit = {
  platform: 'telegram',
  clientId: '1712345678901234567',
  utmSource: 'yandex',
  utmMedium: 'cpc',
  utmCampaign: 'winter',
  utmContent: 'banner',
  utmTerm: 'купить',
  yclid: '1234567890',
  referrer: 'https://ya.ru/',
  landingUrl: 'https://site.ru/?utm_source=yandex',
  pageUrl: 'https://site.ru/catalog',
};

describe('widgetEventRequestSchema', () => {
  it.each(['open', 'timer_show', 'exit_show'])('%s: принимается', (type) => {
    expect(widgetEventRequestSchema.parse({ type })).toEqual({ type });
  });

  it.each(['load', 'click', 'OPEN', '', 1, null])('%s: отклоняется', (type) => {
    expect(widgetEventRequestSchema.safeParse({ type }).success).toBe(false);
  });
});

describe('createVisitRequestSchema', () => {
  it('полный визит принимается как есть', () => {
    expect(createVisitRequestSchema.parse(validVisit)).toEqual(validVisit);
  });

  it('необязательные поля: нет, null или пустая строка дают null', () => {
    const parsed = createVisitRequestSchema.parse({
      platform: 'max',
      clientId: null,
      utmSource: '',
      referrer: '',
      pageUrl: 'http://site.ru/',
    });
    expect(parsed).toEqual({
      platform: 'max',
      clientId: null,
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      utmTerm: null,
      yclid: null,
      referrer: null,
      landingUrl: null,
      pageUrl: 'http://site.ru/',
    });
  });

  it.each([
    ['platform', 'whatsapp'],
    ['platform', undefined],
    ['clientId', 'abc'],
    ['clientId', '1'.repeat(widgetApiLimits.clientId + 1)],
    ['utmSource', 'a'.repeat(widgetApiLimits.utm + 1)],
    ['utmTerm', 5],
    ['yclid', 'y'.repeat(widgetApiLimits.yclid + 1)],
    ['referrer', 'javascript:alert(1)'],
    ['referrer', 'android-app://com.google'],
    ['landingUrl', 'JAVASCRIPT:alert(1)'],
    ['landingUrl', 'data:text/html,<script>1</script>'],
    ['pageUrl', 'javascript:alert(1)'],
    ['pageUrl', 'ftp://site.ru/'],
    ['pageUrl', 'site.ru/page'],
    ['pageUrl', ''],
    ['pageUrl', undefined],
    ['pageUrl', `https://site.ru/${'a'.repeat(widgetApiLimits.url)}`],
  ])('%s = %s: отклоняется', (field, value) => {
    const result = createVisitRequestSchema.safeParse({ ...validVisit, [field]: value });
    expect(result.success).toBe(false);
  });

  it('адреса на пределе длины принимаются', () => {
    const url = `https://site.ru/${'a'.repeat(widgetApiLimits.url - 'https://site.ru/'.length)}`;
    expect(url.length).toBe(widgetApiLimits.url);
    expect(createVisitRequestSchema.parse({ ...validVisit, pageUrl: url }).pageUrl).toBe(url);
  });

  it('лишние поля (accountId, siteId, code) отбрасываются', () => {
    const parsed = createVisitRequestSchema.parse({
      ...validVisit,
      accountId: 'x',
      siteId: 'y',
      code: 'AAAAAAAAAAAAAAAA',
    });
    expect(parsed).toEqual(validVisit);
  });
});

describe('ответы', () => {
  it('настройки: настройки виджета, счётчик, список мессенджеров', () => {
    const response = {
      settings: defaultWidgetSettings,
      metrikaCounterId: '12345678',
      messengers: [{ platform: 'telegram' }],
    };
    expect(widgetPublicSettingsResponseSchema.parse(response)).toEqual(response);
  });

  it('визит: код из 16 символов', () => {
    expect(createVisitResponseSchema.parse({ code: 'Ab3'.repeat(5) + 'x' })).toEqual({
      code: 'Ab3Ab3Ab3Ab3Ab3x',
    });
    expect(createVisitResponseSchema.safeParse({ code: 'short' }).success).toBe(false);
  });
});

// TASK-023: имя бота у мессенджера. Поле необязательное: ответ без него остаётся верным.
describe('имя бота в настройках', () => {
  const withMessengers = (messengers: unknown) =>
    widgetPublicSettingsResponseSchema.safeParse({
      settings: defaultWidgetSettings,
      metrikaCounterId: null,
      messengers,
    });

  it('имя бота принимается и возвращается', () => {
    const parsed = withMessengers([{ platform: 'telegram', username: 'Shop_Help_bot' }]);
    expect(parsed.success && parsed.data.messengers).toEqual([
      { platform: 'telegram', username: 'Shop_Help_bot' },
    ]);
  });

  it('без имени бота ответ верный (старый вид ответа сервера)', () => {
    expect(withMessengers([{ platform: 'telegram' }]).success).toBe(true);
  });

  it('имя бота только 5-32 латинских букв, цифр и _: оно попадает в адрес t.me', () => {
    for (const username of [
      'abcd',
      'a'.repeat(33),
      'bad name_bot',
      'shop/bot',
      'shop?bot',
      'шоп_bot',
      '',
      'shop-bot',
      12345,
    ]) {
      expect(withMessengers([{ platform: 'telegram', username }]).success).toBe(false);
    }
    expect(withMessengers([{ platform: 'telegram', username: 'a'.repeat(32) }]).success).toBe(true);
  });
});
