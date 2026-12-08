import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildVisitRequest } from '../src/attribution.ts';
import { readScriptConfig } from '../src/script-tag.ts';
import { startWidget } from '../src/widget.ts';
import { API, SITE_KEY, stubServer } from './helpers.ts';

// TASK-023, круг 2: виджет работает в браузерах цели сборки (Safari/iOS 16.4, Chrome 111),
// где нет URL.canParse (Safari 17, Chrome 120). Сборщик понижает только синтаксис,
// новые методы встроенных объектов он не добавляет.

// URL в happy-dom наследует canParse от URL Node, поэтому метод не удаляется,
// а закрывается своим полем undefined; после теста поле убирается.
const ownCanParse = Object.getOwnPropertyDescriptor(URL, 'canParse');

beforeEach(() => {
  Object.defineProperty(URL, 'canParse', { value: undefined, configurable: true, writable: true });
});

afterEach(() => {
  Reflect.deleteProperty(URL, 'canParse');
  if (ownCanParse !== undefined) {
    Object.defineProperty(URL, 'canParse', ownCanParse);
  }
  document.head.replaceChildren();
  document.body.replaceChildren();
});

describe('без URL.canParse', () => {
  it('подмена действует: метода нет', () => {
    expect(Reflect.get(URL, 'canParse')).toBeUndefined();
  });

  it('ключ и адрес сервера читаются из тега, в том числе запасным путём', () => {
    const script = document.createElement('script');
    script.type = 'text/plain';
    script.src = 'https://app.example.ru/api/widget.js';
    script.dataset['siteKey'] = SITE_KEY;
    document.head.append(script);
    const expected = { siteKey: SITE_KEY, apiOrigin: 'https://app.example.ru' };
    expect(readScriptConfig(script, document)).toEqual(expected);
    expect(readScriptConfig(null, document)).toEqual(expected);
  });

  it('данные визита собираются', () => {
    const request = buildVisitRequest({
      platform: 'telegram',
      clientId: null,
      landingUrl: 'https://site.test/?utm_source=ya',
      referrer: 'не адрес',
      pageUrl: `https://site.test/p?q=${'x'.repeat(3000)}`,
    });
    expect(request).toMatchObject({
      utmSource: 'ya',
      landingUrl: 'https://site.test/?utm_source=ya',
      referrer: null,
      pageUrl: 'https://site.test/p',
    });
  });

  it('виджет запускается и показывает кнопку', async () => {
    stubServer();
    const widget = await startWidget({ siteKey: SITE_KEY, apiOrigin: API });
    expect(widget).not.toBeNull();
    expect(document.querySelector('[data-bh-widget]')).not.toBeNull();
    widget?.stop();
  });
});
