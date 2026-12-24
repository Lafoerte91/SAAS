import { describe, expect, it } from 'vitest';
import { originAllowedForDomain } from '../src/origin.ts';

describe('originAllowedForDomain', () => {
  it('сам домен сайта: можно', () => {
    expect(originAllowedForDomain('https://site.ru', 'site.ru')).toBe(true);
  });

  it('поддомен сайта: можно', () => {
    expect(originAllowedForDomain('https://shop.site.ru', 'site.ru')).toBe(true);
    expect(originAllowedForDomain('https://a.b.site.ru', 'site.ru')).toBe(true);
  });

  it('чужой домен, оканчивающийся теми же буквами: нельзя', () => {
    expect(originAllowedForDomain('https://evilsite.ru', 'site.ru')).toBe(false);
  });

  it('домен сайта внутри чужого адреса: нельзя', () => {
    expect(originAllowedForDomain('https://site.ru.evil.test', 'site.ru')).toBe(false);
    expect(originAllowedForDomain('https://evil.test', 'site.ru')).toBe(false);
  });

  it('родитель сайта не подходит к его поддомену', () => {
    expect(originAllowedForDomain('https://site.ru', 'shop.site.ru')).toBe(false);
  });

  it('без https, с портом, с путём, без Origin: нельзя', () => {
    expect(originAllowedForDomain('http://site.ru', 'site.ru')).toBe(false);
    expect(originAllowedForDomain('https://site.ru:8443', 'site.ru')).toBe(false);
    expect(originAllowedForDomain('https://site.ru/page', 'site.ru')).toBe(false);
    expect(originAllowedForDomain(undefined, 'site.ru')).toBe(false);
    expect(originAllowedForDomain('', 'site.ru')).toBe(false);
    expect(originAllowedForDomain('null', 'site.ru')).toBe(false);
  });
});
