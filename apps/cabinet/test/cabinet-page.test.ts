import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import CabinetPage from '../src/pages/CabinetPage.vue';

function stubFetch(handler: () => Promise<Response>) {
  const fetchMock = vi.fn(handler);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('страница «Кабинет»: состояние сервера', () => {
  it('сервер ответил {"status":"ok"}: «Сервер доступен»', async () => {
    const fetchMock = stubFetch(async () => new Response('{"status":"ok"}', { status: 200 }));
    const wrapper = mount(CabinetPage);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith('/health', expect.anything());
    expect(wrapper.text()).toContain('Сервер доступен');
  });

  it('сервер ответил ошибкой: «Сервер недоступен»', async () => {
    stubFetch(async () => new Response('{"error":"internal_error"}', { status: 500 }));
    const wrapper = mount(CabinetPage);
    await flushPromises();
    expect(wrapper.text()).toContain('Сервер недоступен');
  });

  it('ответ неверного формата: «Сервер недоступен»', async () => {
    stubFetch(async () => new Response('{"status":"down"}', { status: 200 }));
    const wrapper = mount(CabinetPage);
    await flushPromises();
    expect(wrapper.text()).toContain('Сервер недоступен');
    expect(wrapper.text()).not.toContain('down');
  });

  it('нет связи: «Сервер недоступен»', async () => {
    stubFetch(async () => {
      throw new TypeError('Failed to fetch');
    });
    const wrapper = mount(CabinetPage);
    await flushPromises();
    expect(wrapper.text()).toContain('Сервер недоступен');
  });

  it('пока ответа нет: «Проверяем сервер»', () => {
    stubFetch(() => new Promise<Response>(() => {}));
    const wrapper = mount(CabinetPage);
    expect(wrapper.text()).toContain('Проверяем сервер');
  });
});

describe('страница «Кабинет»: текст сервера не попадает на страницу (tester)', () => {
  const scriptPayload = '<script>alert("xss_script")</script>';
  const imgPayload = '<img src=x onerror=alert("xss_img")>';

  // Ни один кусок присланного сервером текста не должен оказаться ни в тексте, ни в разметке.
  function expectNoPayload(html: string, text: string) {
    for (const piece of ['<script', 'xss_script', '<img', 'onerror', 'xss_img', 'alert(']) {
      expect(html).not.toContain(piece);
      expect(text).not.toContain(piece);
    }
  }

  it('код ошибки с <script> и <img onerror>: «Сервер недоступен», кода на странице нет', async () => {
    stubFetch(
      async () =>
        new Response(JSON.stringify({ error: scriptPayload + imgPayload }), { status: 500 }),
    );
    const wrapper = mount(CabinetPage);
    await flushPromises();
    expect(wrapper.text()).toContain('Сервер недоступен');
    expectNoPayload(wrapper.html(), wrapper.text());
  });

  it('известный код и лишнее поле с разметкой: текста сервера на странице нет', async () => {
    stubFetch(
      async () =>
        new Response(
          JSON.stringify({ error: 'internal_error', message: scriptPayload, detail: imgPayload }),
          { status: 500 },
        ),
    );
    const wrapper = mount(CabinetPage);
    await flushPromises();
    expect(wrapper.text()).toContain('Сервер недоступен');
    expectNoPayload(wrapper.html(), wrapper.text());
  });

  it('успешный ответ с разметкой в status: «Сервер недоступен», разметки нет', async () => {
    stubFetch(async () => new Response(JSON.stringify({ status: scriptPayload }), { status: 200 }));
    const wrapper = mount(CabinetPage);
    await flushPromises();
    expect(wrapper.text()).toContain('Сервер недоступен');
    expectNoPayload(wrapper.html(), wrapper.text());
  });

  it('успешный ответ с лишними полями-разметкой: «Сервер доступен», полей на странице нет', async () => {
    stubFetch(
      async () =>
        new Response(JSON.stringify({ status: 'ok', note: scriptPayload, banner: imgPayload }), {
          status: 200,
        }),
    );
    const wrapper = mount(CabinetPage);
    await flushPromises();
    expect(wrapper.text()).toContain('Сервер доступен');
    expectNoPayload(wrapper.html(), wrapper.text());
  });

  it('ответ HTML-страницей (прокси) с <script>: «Сервер недоступен», разметки нет', async () => {
    stubFetch(
      async () =>
        new Response('<html><body>' + scriptPayload + imgPayload + '</body></html>', {
          status: 502,
        }),
    );
    const wrapper = mount(CabinetPage);
    await flushPromises();
    expect(wrapper.text()).toContain('Сервер недоступен');
    expectNoPayload(wrapper.html(), wrapper.text());
  });

  it('текст ошибки браузера с разметкой: на странице нет', async () => {
    stubFetch(async () => {
      throw new TypeError(scriptPayload + imgPayload);
    });
    const wrapper = mount(CabinetPage);
    await flushPromises();
    expect(wrapper.text()).toContain('Сервер недоступен');
    expectNoPayload(wrapper.html(), wrapper.text());
  });

  it('в документе не появилось элементов <script> и <img> из ответа', async () => {
    stubFetch(
      async () =>
        new Response(JSON.stringify({ error: scriptPayload + imgPayload }), { status: 500 }),
    );
    const wrapper = mount(CabinetPage, { attachTo: document.body });
    await flushPromises();
    expect(document.querySelectorAll('img').length).toBe(0);
    expect(document.querySelectorAll('[onerror]').length).toBe(0);
    expect(document.body.querySelectorAll('script').length).toBe(0);
    expect(document.body.textContent).not.toContain('xss_');
    wrapper.unmount();
  });
});
