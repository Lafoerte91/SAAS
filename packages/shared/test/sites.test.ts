import { describe, expect, it } from 'vitest';
import {
  createSiteRequestSchema,
  generateSiteKey,
  metrikaCounterIdSchema,
  siteDomainSchema,
  siteKeySchema,
} from '../src/index.ts';

// TASK-021: схемы сайта (домен, номер счётчика Метрики, ключ сайта).

describe('siteDomainSchema', () => {
  it.each([
    ['site.ru', 'site.ru'],
    ['  Site.RU  ', 'site.ru'],
    ['www.site.ru', 'www.site.ru'],
    ['shop.my-site.com', 'shop.my-site.com'],
    ['xn--e1afmkfd.xn--p1ai', 'xn--e1afmkfd.xn--p1ai'],
  ])('%s: принимается как %s', (input, expected) => {
    expect(siteDomainSchema.parse(input)).toBe(expected);
  });

  it('IDN переводится в punycode', () => {
    expect(siteDomainSchema.parse('пример.рф')).toBe('xn--e1afmkfd.xn--p1ai');
    expect(siteDomainSchema.parse('Магазин.Пример.РФ')).toBe('xn--80aairftm.xn--e1afmkfd.xn--p1ai');
  });

  it('www. не отрезается', () => {
    expect(siteDomainSchema.parse('WWW.Example.com')).toBe('www.example.com');
  });

  it.each([
    'https://site.ru',
    'https://site.ru/page',
    'http://site.ru',
    'site.ru/page',
    'site.ru:8080',
    '*.site.ru',
    'site.ru?x=1',
    'site.ru#top',
    'user@site.ru',
    'site ru',
    'site.ru.',
    '.site.ru',
    'site..ru',
    'localhost',
    'site',
    '127.0.0.1',
    '[::1]',
    '-site.ru',
    'site-.ru',
    'site.ru\\x',
    'si%74e.ru',
    '',
    '   ',
    'a'.repeat(64) + '.ru',
    // 254 символа: длиннее предела имени хоста (253), но короче предела ввода.
    `${'a'.repeat(62)}.${'b'.repeat(62)}.${'c'.repeat(62)}.${'d'.repeat(62)}.ru`,
  ])('%s: отклоняется с понятной ошибкой', (input) => {
    const result = siteDomainSchema.safeParse(input);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toMatch(/домен/i);
  });

  it('не строка: отклоняется', () => {
    expect(siteDomainSchema.safeParse(123).success).toBe(false);
    expect(siteDomainSchema.safeParse(null).success).toBe(false);
  });

  it('очень длинная строка отклоняется до разбора', () => {
    expect(siteDomainSchema.safeParse('a'.repeat(10_000) + '.ru').success).toBe(false);
  });
});

describe('metrikaCounterIdSchema', () => {
  it.each([
    ['12345678', '12345678'],
    [' 98765 ', '98765'],
    ['', null],
    [null, null],
  ])('%s: %s', (input, expected) => {
    expect(metrikaCounterIdSchema.parse(input)).toBe(expected);
  });

  it.each(['12a45', '-123', '1.5', '1 2', '1'.repeat(13), '١٢٣'])('%s: отклоняется', (input) => {
    const result = metrikaCounterIdSchema.safeParse(input);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toMatch(/цифр/);
  });

  it('число вместо строки отклоняется', () => {
    expect(metrikaCounterIdSchema.safeParse(123).success).toBe(false);
  });
});

describe('createSiteRequestSchema', () => {
  it('счётчик можно не указывать', () => {
    expect(createSiteRequestSchema.parse({ domain: 'Site.ru' })).toEqual({
      domain: 'site.ru',
      metrikaCounterId: null,
    });
  });
});

describe('ключ сайта', () => {
  it('generateSiteKey: 24 символа A-Z a-z 0-9 (больше 128 бит), проходит схему', () => {
    const key = generateSiteKey();
    expect(key).toMatch(/^[A-Za-z0-9]{24}$/);
    expect(siteKeySchema.safeParse(key).success).toBe(true);
    // 24 символа из 62: 24 * log2(62) ≈ 142,9 бита.
    expect(24 * Math.log2(62)).toBeGreaterThan(128);
  });

  it('1000 ключей разные, встречаются все 62 символа', () => {
    const keys = Array.from({ length: 1000 }, () => generateSiteKey());
    expect(new Set(keys).size).toBe(1000);
    expect(new Set(keys.join('')).size).toBe(62);
  });

  it.each(['', 'a'.repeat(23), 'a'.repeat(25), 'a'.repeat(23) + '_', 'a'.repeat(23) + 'я'])(
    'схема отклоняет %s',
    (key) => {
      expect(siteKeySchema.safeParse(key).success).toBe(false);
    },
  );
});
