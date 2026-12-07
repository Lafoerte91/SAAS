import { describe, expect, it } from 'vitest';
import indexHtml from '../index.html?raw';
import stylesCss from '../src/styles.css?raw';
import { pageHeaders } from '../page-headers.ts';

// TASK-020, требование 13 docs/security/TASK-014.md: страницы ссылок из писем (и весь кабинет)
// не грузят сторонние ресурсы и не отдают адрес в заголовке Referer.

// Все файлы .vue кабинета текстом.
const vueFiles = import.meta.glob<string>('../src/**/*.vue', {
  query: '?raw',
  import: 'default',
  eager: true,
});

// Адрес на другой сайт: http://, https:// или //узел.
const externalUrl = /(https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}/i;
// Атрибуты и правила, которыми страница загружает ресурс.
const resourceRef =
  /(src|href|action)\s*=\s*["'](https?:)?\/\/|url\(\s*["']?(https?:)?\/\/|@import/i;

describe('страницы кабинета без сторонних ресурсов', () => {
  it('index.html: Referrer-Policy no-referrer в meta и подгонка под ширину телефона', () => {
    expect(indexHtml).toContain('<meta name="referrer" content="no-referrer" />');
    expect(indexHtml).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    );
  });

  it('index.html и styles.css ничего не грузят с других адресов', () => {
    expect(indexHtml).not.toMatch(externalUrl);
    expect(stylesCss).not.toMatch(resourceRef);
  });

  it('файлы .vue ничего не грузят с других адресов', () => {
    const names = Object.keys(vueFiles);
    expect(names.length).toBeGreaterThan(5);
    for (const [name, text] of Object.entries(vueFiles)) {
      expect(resourceRef.test(text), name).toBe(false);
    }
  });

  it('сервер разработки и предпросмотр Vite отдают Referrer-Policy: no-referrer', () => {
    expect(pageHeaders).toEqual({ 'Referrer-Policy': 'no-referrer' });
  });
});
