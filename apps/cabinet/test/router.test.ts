import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory } from 'vue-router';
import App from '../src/App.vue';
import { createAppRouter } from '../src/router.ts';

// Открывает приложение на заданном адресе. История в памяти, а не в адресной строке:
// так тест не зависит от браузера.
async function openAt(path: string) {
  const router = createAppRouter(createMemoryHistory());
  await router.push(path);
  await router.isReady();
  const wrapper = mount(App, { global: { plugins: [router] } });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  // Страница «Кабинет» спрашивает сервер; в тестах маршрутов ответ не важен.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{"status":"ok"}', { status: 200 })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('маршруты кабинета', () => {
  it('/login открывает страницу «Вход»', async () => {
    const wrapper = await openAt('/login');
    expect(wrapper.find('h1').text()).toBe('Вход');
  });

  it('/ открывает страницу «Кабинет»', async () => {
    const wrapper = await openAt('/');
    expect(wrapper.find('h1').text()).toBe('Кабинет');
  });

  it('неизвестный адрес открывает «Не найдено»', async () => {
    const wrapper = await openAt('/net-takoy-stranicy/123');
    expect(wrapper.find('h1').text()).toBe('Не найдено');
  });

  it('на каждой странице есть шапка с названием сервиса и местом под переключатель аккаунта', async () => {
    const wrapper = await openAt('/login');
    const header = wrapper.find('header');
    expect(header.exists()).toBe(true);
    expect(header.find('[data-test="service-name"]').text()).not.toBe('');
    expect(header.find('[data-test="account-switcher"]').exists()).toBe(true);
  });
});
