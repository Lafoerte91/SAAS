import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory } from 'vue-router';
import App from '../src/App.vue';
import { createAppRouter } from '../src/router.ts';
import { ACCOUNT_A, meWith } from './helpers/fake-server.ts';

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
  // /api/me (TASK-020): вошедший пользователь, иначе закрытая страница «Кабинет» ведёт на вход.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string) =>
      path === '/api/me'
        ? new Response(JSON.stringify(meWith(ACCOUNT_A)), { status: 200 })
        : new Response('{"status":"ok"}', { status: 200 }),
    ),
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

describe('маршруты кабинета: необычные адреса (tester)', () => {
  it('/login/ (слэш в конце) открывает «Вход»', async () => {
    const wrapper = await openAt('/login/');
    expect(wrapper.find('h1').text()).toBe('Вход');
  });

  it('//login (двойной слэш в начале) не открывает чужую страницу и не падает', async () => {
    const wrapper = await openAt('//login');
    expect(['Вход', 'Не найдено']).toContain(wrapper.find('h1').text());
  });

  it('/login//extra (лишний сегмент) открывает «Не найдено»', async () => {
    const wrapper = await openAt('/login//extra');
    expect(wrapper.find('h1').text()).toBe('Не найдено');
  });

  it('/login с параметрами и фрагментом открывает «Вход»', async () => {
    const wrapper = await openAt('/login?next=%2F&x=1#top');
    expect(wrapper.find('h1').text()).toBe('Вход');
  });

  it('/ с параметрами и фрагментом открывает «Кабинет»', async () => {
    const wrapper = await openAt('/?utm_source=test#section');
    expect(wrapper.find('h1').text()).toBe('Кабинет');
  });

  it('неизвестный адрес с разметкой в параметрах: «Не найдено», параметры на страницу не попадают', async () => {
    const wrapper = await openAt(
      '/nichego?q=%3Cscript%3Exss_q%3C%2Fscript%3E#%3Cimg%20onerror%3Dxss_h%3E',
    );
    expect(wrapper.find('h1').text()).toBe('Не найдено');
    expect(wrapper.html()).not.toContain('xss_');
    expect(wrapper.text()).not.toContain('xss_');
  });

  it('неизвестный адрес с разметкой в пути: путь на страницу не попадает', async () => {
    const wrapper = await openAt('/%3Cscript%3Exss_p%3C%2Fscript%3E');
    expect(wrapper.find('h1').text()).toBe('Не найдено');
    expect(wrapper.text()).not.toContain('xss_');
    expect(wrapper.find('script').exists()).toBe(false);
  });

  it('/LOGIN (другой регистр) открывает «Вход»: Vue Router по умолчанию не различает регистр', async () => {
    const wrapper = await openAt('/LOGIN');
    expect(wrapper.find('h1').text()).toBe('Вход');
  });

  it('/Login/ (другой регистр и слэш) открывает «Вход»', async () => {
    const wrapper = await openAt('/Login/');
    expect(wrapper.find('h1').text()).toBe('Вход');
  });

  it('очень длинный неизвестный адрес открывает «Не найдено»', async () => {
    const wrapper = await openAt('/' + 'a/'.repeat(2000));
    expect(wrapper.find('h1').text()).toBe('Не найдено');
  });
});
