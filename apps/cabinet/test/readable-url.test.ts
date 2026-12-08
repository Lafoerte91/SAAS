import { describe, expect, it } from 'vitest';
import { readableUrl } from '../src/chat-format.ts';

// TASK-027: текст ссылки в «Откуда пришёл» из того же разобранного адреса, что и href.

describe('readableUrl', () => {
  it.each([
    ['https://пример.рф/', 'https://пример.рф/'],
    ['https://xn--e1afmkfd.xn--p1ai/', 'https://пример.рф/'],
    ['https://магазин.пример.рф:8443/a?b=1#c', 'https://магазин.пример.рф:8443/a?b=1#c'],
    ['https://bücher.de/', 'https://bücher.de/'],
    ['https://例え.テスト/', 'https://例え.テスト/'],
    ['http://user:pass@site.ru/', 'http://user:pass@site.ru/'],
    ['https://site.ru/путь', 'https://site.ru/%D0%BF%D1%83%D1%82%D1%8C'],
    ['https://[::1]:8080/', 'https://[::1]:8080/'],
    ['https://192.168.0.1/', 'https://192.168.0.1/'],
  ])('%s → %s, и это тот же адрес', (value, text) => {
    const url = new URL(value);

    expect(readableUrl(url)).toBe(text);
    expect(new URL(readableUrl(url)).href).toBe(url.href);
  });

  it('неверный punycode остаётся как есть', () => {
    const url = new URL('https://site.ru/');
    // URL не пропустит неверный punycode в hostname, поэтому проверяем через подмену.
    Object.defineProperty(url, 'hostname', { value: 'xn--999999999.ru' });

    expect(readableUrl(url)).toBe('https://xn--999999999.ru/');
  });

  // Круг 2 (reviewer, рекомендация 2): на любой ошибке разбора остаётся исходное имя,
  // отрисовка не падает. URL такие имена не пропускает, поэтому имя подменяется.
  it.each([
    ['очень длинная метка (числа уходят в Infinity/NaN)', 'xn--' + '9'.repeat(5000)],
    ['символ за пределом юникода', 'xn--99999a'],
    ['дефис в начале (по RFC разбор с начала строки)', 'xn---80ak6aa92e'],
    ['не цифра punycode', 'xn--ab!cd'],
    ['символ вне ASCII в базовой части', 'xn--пример-abc'],
  ])('%s: исходное имя хоста', (_name, label) => {
    const url = new URL('https://site.ru/');
    Object.defineProperty(url, 'hostname', { value: `${label}.ru` });

    expect(() => readableUrl(url)).not.toThrow();
    expect(readableUrl(url)).toBe(`https://${label}.ru/`);
  });
});
