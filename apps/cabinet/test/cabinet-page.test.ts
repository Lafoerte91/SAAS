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
