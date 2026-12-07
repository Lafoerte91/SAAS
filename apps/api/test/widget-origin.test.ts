import { describe, expect, it } from 'vitest';
import { originAllowedForDomain, originHost } from '../src/modules/widget/origin.ts';

// TASK-022: заголовок Origin запросов скрипта виджета. Принимается только https://хост
// без порта и пути, хост равен домену сайта или его поддомену (по границе точки).

describe('originHost', () => {
  it.each([
    ['https://site.ru', 'site.ru'],
    ['https://www.site.ru', 'www.site.ru'],
    ['https://xn--e1afmkfd.xn--p1ai', 'xn--e1afmkfd.xn--p1ai'],
  ])('%s: хост %s', (origin, host) => {
    expect(originHost(origin)).toBe(host);
  });

  it.each([
    undefined,
    '',
    'null',
    'site.ru',
    'http://site.ru',
    'ftp://site.ru',
    'chrome-extension://abcdef',
    'file://',
    'https://site.ru:8443',
    'https://site.ru:443',
    'https://site.ru/',
    'https://site.ru/page',
    'https://user@site.ru',
    'https://SITE.ru',
    'https://site.ru.',
    ` https://site.ru`,
    `https://${'a'.repeat(300)}.ru`,
  ])('%s: не принимается', (origin) => {
    expect(originHost(origin)).toBeUndefined();
  });
});

describe('originAllowedForDomain', () => {
  it.each([
    ['https://site.ru', 'site.ru'],
    ['https://www.site.ru', 'site.ru'],
    ['https://shop.msk.site.ru', 'site.ru'],
    ['https://www.site.ru', 'www.site.ru'],
  ])('%s для домена %s: да', (origin, domain) => {
    expect(originAllowedForDomain(origin, domain)).toBe(true);
  });

  it.each([
    ['https://evilsite.ru', 'site.ru'],
    ['https://site.ru.evil.com', 'site.ru'],
    ['https://site.ru', 'www.site.ru'],
    ['https://other.ru', 'site.ru'],
    ['https://ru', 'site.ru'],
    ['http://site.ru', 'site.ru'],
    ['https://site.ru:8080', 'site.ru'],
    ['null', 'site.ru'],
    [undefined, 'site.ru'],
  ])('%s для домена %s: нет', (origin, domain) => {
    expect(originAllowedForDomain(origin, domain)).toBe(false);
  });
});
