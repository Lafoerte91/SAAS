import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { forgetSession } from '../src/session.ts';
import { ACCOUNT_A, fakeServer, meWith, unauthorized } from './helpers/fake-server.ts';
import { closeApps, openApp } from './helpers/open-app.ts';

// TASK-020: переходы маршрутизатора: закрытые страницы без сессии ведут на вход,
// после входа возврат только на свой маршрут.

const health = () => ({ body: { status: 'ok' } });

beforeEach(() => {
  forgetSession();
});

afterEach(() => {
  closeApps();
  vi.unstubAllGlobals();
});

// Сервер, где вход удаётся: до входа /api/me отвечает 401, после входа данные пользователя.
function serverWithLogin() {
  let loggedIn = false;
  return fakeServer({
    'GET /api/me': () => (loggedIn ? { body: meWith(ACCOUNT_A) } : unauthorized),
    'POST /api/auth/login': () => {
      loggedIn = true;
      return { body: { status: 'ok' } };
    },
    'GET /health': health,
  });
}

async function submitLogin(wrapper: Awaited<ReturnType<typeof openApp>>['wrapper']) {
  await wrapper.find('[data-test="email"]').setValue('user@example.test');
  await wrapper.find('[data-test="password"]').setValue('пароль-для-входа');
  await wrapper.find('form').trigger('submit');
  await flushPromises();
}

describe('закрытые страницы без сессии', () => {
  it('/ без сессии: страница входа, в next исходный адрес', async () => {
    fakeServer({ 'GET /api/me': () => unauthorized, 'GET /health': health });

    const { wrapper, router } = await openApp('/?tab=1');

    expect(router.currentRoute.value.name).toBe('login');
    expect(router.currentRoute.value.query['next']).toBe('/?tab=1');
    expect(wrapper.find('h1').text()).toBe('Вход');
  });

  it('/ без связи с сервером: тоже страница входа', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );

    const { router } = await openApp('/');

    expect(router.currentRoute.value.name).toBe('login');
  });

  it('/ с сессией: «Кабинет»', async () => {
    fakeServer({ 'GET /api/me': () => ({ body: meWith(ACCOUNT_A) }), 'GET /health': health });

    const { wrapper } = await openApp('/');

    expect(wrapper.find('h1').text()).toBe('Кабинет');
  });

  it.each([
    ['/register', 'Регистрация'],
    ['/check-email', 'Подтвердите почту'],
    ['/forgot-password', 'Восстановление пароля'],
    ['/verify-email', 'Подтверждение почты'],
    ['/reset-password', 'Новый пароль'],
    ['/login', 'Вход'],
  ])('%s открывается без сессии: «%s»', async (path, title) => {
    fakeServer({ 'GET /api/me': () => unauthorized });

    const { wrapper, router } = await openApp(path);

    expect(router.currentRoute.value.path).toBe(path);
    expect(wrapper.find('h1').text()).toBe(title);
  });
});

describe('возврат после входа', () => {
  it('вход со страницы, куда привела закрытая страница: возврат на неё', async () => {
    serverWithLogin();
    const { wrapper, router } = await openApp('/?tab=1');

    await submitLogin(wrapper);

    expect(router.currentRoute.value.fullPath).toBe('/?tab=1');
    expect(wrapper.find('h1').text()).toBe('Кабинет');
  });

  it.each([
    '//evil.example',
    '/\\evil.example',
    'https://evil.example',
    'javascript:alert(1)',
    '/net-takoy-stranicy',
  ])('next=%s: после входа на главную', async (next) => {
    serverWithLogin();
    const { wrapper, router } = await openApp(`/login?next=${encodeURIComponent(next)}`);

    await submitLogin(wrapper);

    expect(router.currentRoute.value.fullPath).toBe('/');
  });
});

describe('страница разработки «Последние письма»', () => {
  it('без devPages маршрута нет: «Не найдено»', async () => {
    fakeServer({});

    const { wrapper } = await openApp('/dev/letters');

    expect(wrapper.find('h1').text()).toBe('Не найдено');
  });

  it('с devPages: страница писем', async () => {
    fakeServer({ 'GET /api/dev/letters': () => ({ body: { letters: [] } }) });

    const { wrapper } = await openApp('/dev/letters', { devPages: true });

    expect(wrapper.find('h1').text()).toBe('Последние письма');
  });
});
