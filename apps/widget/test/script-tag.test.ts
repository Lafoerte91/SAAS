import { afterEach, describe, expect, it } from 'vitest';
import { readScriptConfig } from '../src/script-tag.ts';

// Ключ сайта из data-site-key своего тега <script>, адрес сервера из адреса скрипта.

const KEY = 'Ab3'.repeat(8);

function addScript(src: string, siteKey: string | null): HTMLScriptElement {
  const script = document.createElement('script');
  // Тег только для чтения атрибутов: тип, который браузер не выполняет.
  script.type = 'text/plain';
  script.src = src;
  if (siteKey !== null) {
    script.dataset['siteKey'] = siteKey;
  }
  document.head.append(script);
  return script;
}

afterEach(() => {
  document.head.replaceChildren();
});

describe('readScriptConfig', () => {
  it('свой тег (document.currentScript): ключ и адрес сервера', () => {
    const script = addScript('https://app.example.ru/api/widget.js', KEY);
    expect(readScriptConfig(script, document)).toEqual({
      siteKey: KEY,
      apiOrigin: 'https://app.example.ru',
    });
  });

  it('currentScript недоступен: тег ищется по data-site-key и адресу /api/widget.js', () => {
    addScript('https://cdn.example.ru/other.js', 'x');
    addScript('https://app.example.ru/api/widget.js?v=2', KEY);
    expect(readScriptConfig(null, document)).toEqual({
      siteKey: KEY,
      apiOrigin: 'https://app.example.ru',
    });
  });

  it('ключ неверного вида или нет ключа: виджет не запускается', () => {
    for (const key of [null, '', 'short', `${KEY}x`, `${KEY.slice(1)}"`]) {
      const script = addScript('https://app.example.ru/api/widget.js', key);
      expect(readScriptConfig(script, document)).toBeNull();
    }
  });

  it('нет тега вовсе: null без ошибки', () => {
    expect(readScriptConfig(null, document)).toBeNull();
  });
});
