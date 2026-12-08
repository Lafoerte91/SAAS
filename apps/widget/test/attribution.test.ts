import { describe, expect, it } from 'vitest';
import { createVisitRequestSchema, widgetApiLimits } from '@saas/shared';
import { buildVisitRequest } from '../src/attribution.ts';

// Данные визита при клике по мессенджеру (ТЗ 7.5): UTM и yclid с первой страницы визита,
// referrer, первая и текущая страницы, ClientID Метрики.

const base = {
  platform: 'telegram' as const,
  clientId: '1712345678901234567',
  landingUrl:
    'https://site.test/?utm_source=yandex&utm_medium=cpc&utm_campaign=winter&utm_content=banner&utm_term=%D0%BA%D1%83%D0%BF%D0%B8%D1%82%D1%8C&yclid=987654321',
  referrer: 'https://ya.ru/search?text=x',
  pageUrl: 'https://site.test/catalog',
};

describe('buildVisitRequest', () => {
  it('UTM и yclid берутся с первой страницы визита, страницы и referrer как есть', () => {
    const request = buildVisitRequest(base);
    expect(request).toEqual({
      platform: 'telegram',
      clientId: '1712345678901234567',
      utmSource: 'yandex',
      utmMedium: 'cpc',
      utmCampaign: 'winter',
      utmContent: 'banner',
      utmTerm: 'купить',
      yclid: '987654321',
      referrer: 'https://ya.ru/search?text=x',
      landingUrl: base.landingUrl,
      pageUrl: 'https://site.test/catalog',
    });
    expect(createVisitRequestSchema.safeParse(request).success).toBe(true);
  });

  it('без меток, без referrer и без ClientID: пустые поля null', () => {
    const request = buildVisitRequest({
      ...base,
      clientId: null,
      landingUrl: 'https://site.test/',
      referrer: '',
    });
    expect(request).toMatchObject({
      clientId: null,
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      utmTerm: null,
      yclid: null,
      referrer: null,
      landingUrl: 'https://site.test/',
    });
    expect(createVisitRequestSchema.safeParse(request).success).toBe(true);
  });

  it('длинные метки обрезаются до пределов сервера', () => {
    const long = 'a'.repeat(1000);
    const request = buildVisitRequest({
      ...base,
      landingUrl: `https://site.test/?utm_source=${long}&yclid=${'1'.repeat(100)}`,
    });
    expect(request.utmSource).toHaveLength(widgetApiLimits.utm);
    expect(request.yclid).toHaveLength(widgetApiLimits.yclid);
    expect(createVisitRequestSchema.safeParse(request).success).toBe(true);
  });

  it('адреса не http(s) и длиннее 2048 не отправляются: сервер отклонил бы весь визит', () => {
    const request = buildVisitRequest({
      ...base,
      referrer: 'android-app://com.google.android.gm/',
      landingUrl: `https://site.test/?q=${'x'.repeat(3000)}`,
      pageUrl: `https://site.test/page?q=${'x'.repeat(3000)}`,
    });
    expect(request.referrer).toBeNull();
    expect(request.landingUrl).toBeNull();
    // Текущая страница обязательна: без параметров, если адрес слишком длинный.
    expect(request.pageUrl).toBe('https://site.test/page');
    expect(createVisitRequestSchema.safeParse(request).success).toBe(true);
  });

  it('часть адреса после # не отправляется (TASK-023 Л-1), даже из старого визита', () => {
    const request = buildVisitRequest({
      ...base,
      landingUrl: 'https://site.test/?utm_source=ya#access_token=AAA',
      pageUrl: 'https://site.test/catalog#refresh_token=BBB',
    });
    expect(request.landingUrl).toBe('https://site.test/?utm_source=ya');
    expect(request.pageUrl).toBe('https://site.test/catalog');
    expect(request.utmSource).toBe('ya');
  });

  it('ClientID не из цифр не отправляется', () => {
    for (const clientId of ['abc', '1'.repeat(41), '12.5', '']) {
      expect(buildVisitRequest({ ...base, clientId }).clientId).toBeNull();
    }
  });

  it('битый адрес первой страницы: метки пустые, ошибки нет', () => {
    const request = buildVisitRequest({ ...base, landingUrl: 'не адрес' });
    expect(request.utmSource).toBeNull();
    expect(request.landingUrl).toBeNull();
  });
});
