import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, type VueWrapper } from '@vue/test-utils';
import { forgetSession } from '../src/session.ts';
import {
  ACCOUNT_A,
  LINK_TOKEN,
  fakeServer,
  meWith,
  unauthorized,
  type FakeReply,
} from './helpers/fake-server.ts';
import { closeApps, openApp } from './helpers/open-app.ts';

// TASK-020: экраны входа: регистрация, «письмо отправлено», подтверждение по ссылке, вход,
// «забыли пароль», новый пароль, выход. Сервер заменён заглушкой.

const PASSWORD = 'пароль-не-короче-10';
const ok = { body: { status: 'ok' } };
const emailSent = { body: { status: 'email_sent' } };
const tooMany: FakeReply = { status: 429, body: { error: 'too_many_requests' } };
const health = () => ({ body: { status: 'ok' } });

beforeEach(() => {
  forgetSession();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  closeApps();
  vi.unstubAllGlobals();
});

function errorOf(wrapper: VueWrapper): string {
  const error = wrapper.find('[data-test="error"]');
  return error.exists() ? error.text() : '';
}

async function fill(wrapper: VueWrapper, fields: Record<string, string>) {
  for (const [name, value] of Object.entries(fields)) {
    await wrapper.find(`[data-test="${name}"]`).setValue(value);
  }
  await wrapper.find('form').trigger('submit');
  await flushPromises();
}

// Отметить галочку согласия на странице регистрации (TASK-032).
async function checkConsent(wrapper: VueWrapper) {
  await wrapper.find('[data-test="consent"]').setValue(true);
}

// Сервер, на котором после указанного запроса появляется сессия.
function serverWithSessionAfter(route: string, reply: () => FakeReply = () => ok) {
  let loggedIn = false;
  return fakeServer({
    'GET /api/me': () => (loggedIn ? { body: meWith(ACCOUNT_A) } : unauthorized),
    [route]: () => {
      const answer = reply();
      loggedIn = (answer.status ?? 200) === 200;
      return answer;
    },
    'GET /health': health,
  });
}

describe('регистрация', () => {
  it('отправляет почту и пароль, ведёт на «Подтвердите почту» с этой почтой', async () => {
    const requests = fakeServer({ 'POST /api/auth/register': () => emailSent });
    const { wrapper, router } = await openApp('/register');
    await checkConsent(wrapper);

    await fill(wrapper, { email: ' User@Example.test ', password: PASSWORD });

    expect(requests.at(-1)).toMatchObject({
      method: 'POST',
      path: '/api/auth/register',
      body: { email: 'user@example.test', password: PASSWORD, consent: true },
    });
    expect(router.currentRoute.value.path).toBe('/check-email');
    expect(wrapper.find('h1').text()).toBe('Подтвердите почту');
    expect(wrapper.text()).toContain('user@example.test');
  });

  it('пароль короче 10 символов: своя подсказка, запроса нет', async () => {
    const requests = fakeServer({});
    const { wrapper } = await openApp('/register');

    await fill(wrapper, { email: 'user@example.test', password: 'короткий' });

    expect(errorOf(wrapper)).toBe('Пароль не короче 10 символов.');
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(0);
  });

  it('почта не того вида: своя подсказка, запроса нет', async () => {
    const requests = fakeServer({});
    const { wrapper } = await openApp('/register');

    await fill(wrapper, { email: 'не-почта', password: PASSWORD });

    expect(errorOf(wrapper)).toBe('Проверьте адрес почты.');
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(0);
  });

  it('429: понятный текст, остаётся на странице', async () => {
    fakeServer({ 'POST /api/auth/register': () => tooMany });
    const { wrapper, router } = await openApp('/register');
    await checkConsent(wrapper);

    await fill(wrapper, { email: 'user@example.test', password: PASSWORD });

    expect(errorOf(wrapper)).toBe('Слишком много попыток. Подождите немного и попробуйте снова.');
    expect(router.currentRoute.value.path).toBe('/register');
  });
});

describe('«Подтвердите почту»: прислать письмо ещё раз', () => {
  it('после регистрации: кнопка шлёт ту же почту, сообщение «отправлено»', async () => {
    const requests = fakeServer({
      'POST /api/auth/register': () => emailSent,
      'POST /api/auth/resend-verification': () => emailSent,
    });
    const { wrapper } = await openApp('/register');
    await checkConsent(wrapper);
    await fill(wrapper, { email: 'user@example.test', password: PASSWORD });

    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(requests.at(-1)).toMatchObject({
      path: '/api/auth/resend-verification',
      body: { email: 'user@example.test' },
    });
    expect(wrapper.find('[data-test="info"]').text()).toBe('Письмо отправлено ещё раз.');
  });

  it('открыта без регистрации: поле почты', async () => {
    const requests = fakeServer({ 'POST /api/auth/resend-verification': () => emailSent });
    const { wrapper } = await openApp('/check-email');

    await fill(wrapper, { email: 'other@example.test' });

    expect(requests.at(-1)).toMatchObject({ body: { email: 'other@example.test' } });
    expect(wrapper.find('[data-test="info"]').text()).toBe('Письмо отправлено ещё раз.');
  });

  it('429: понятный текст', async () => {
    fakeServer({ 'POST /api/auth/resend-verification': () => tooMany });
    const { wrapper } = await openApp('/check-email');

    await fill(wrapper, { email: 'other@example.test' });

    expect(errorOf(wrapper)).toBe('Слишком много попыток. Подождите немного и попробуйте снова.');
  });
});

describe('подтверждение почты по ссылке', () => {
  it('токен убран из адреса до запроса, отправлен в теле POST; затем кабинет', async () => {
    const requests = serverWithSessionAfter('POST /api/auth/verify-email');

    const { wrapper, router } = await openApp(`/verify-email#token=${LINK_TOKEN}`, {
      addressBar: true,
    });

    const verify = requests.find((request) => request.path === '/api/auth/verify-email');
    expect(verify?.body).toEqual({ token: LINK_TOKEN });
    expect(verify?.href).not.toContain(LINK_TOKEN);
    expect(window.location.href).not.toContain(LINK_TOKEN);
    expect(JSON.stringify(window.history.state)).not.toContain(LINK_TOKEN);
    expect(router.currentRoute.value.path).toBe('/');
    expect(wrapper.find('h1').text()).toBe('Кабинет');
  });

  it('ссылка устарела (400 invalid_token): свой текст, токена в адресе нет', async () => {
    serverWithSessionAfter('POST /api/auth/verify-email', () => ({
      status: 400,
      body: { error: 'invalid_token', message: 'server_text' },
    }));

    const { wrapper, router } = await openApp(`/verify-email#token=${LINK_TOKEN}`, {
      addressBar: true,
    });

    expect(errorOf(wrapper)).toBe('Ссылка недействительна или устарела. Запросите новую.');
    expect(wrapper.text()).not.toContain('server_text');
    expect(window.location.href).not.toContain(LINK_TOKEN);
    expect(router.currentRoute.value.fullPath).toBe('/verify-email');
    expect(wrapper.find('a[href="/check-email"]').exists()).toBe(true);
  });

  it('токена нет или он не того вида: запроса нет, своя подсказка', async () => {
    const requests = fakeServer({});

    const { wrapper } = await openApp('/verify-email#token=<script>', { addressBar: true });

    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(0);
    expect(errorOf(wrapper)).toBe(
      'В ссылке нет кода подтверждения. Откройте ссылку из письма целиком.',
    );
    expect(window.location.hash).toBe('');
  });
});

describe('вход', () => {
  it('неверная почта или пароль (401): свой текст, текст сервера не показывается', async () => {
    fakeServer({
      'GET /api/me': () => unauthorized,
      'POST /api/auth/login': () => ({
        status: 401,
        body: { error: 'invalid_credentials', message: 'server_text' },
      }),
    });
    const { wrapper, router } = await openApp('/login');

    await fill(wrapper, { email: 'user@example.test', password: 'неверный' });

    expect(errorOf(wrapper)).toBe('Неверная почта или пароль.');
    expect(wrapper.text()).not.toContain('server_text');
    expect(router.currentRoute.value.path).toBe('/login');
  });

  it('почта не подтверждена (403): свой текст и ссылка «прислать письмо ещё раз»', async () => {
    fakeServer({
      'POST /api/auth/login': () => ({ status: 403, body: { error: 'email_not_verified' } }),
    });
    const { wrapper } = await openApp('/login');

    await fill(wrapper, { email: 'user@example.test', password: PASSWORD });

    expect(errorOf(wrapper)).toBe(
      'Почта не подтверждена. Откройте ссылку из письма или запросите новое письмо.',
    );
    expect(wrapper.find('a[href="/check-email"]').exists()).toBe(true);
  });

  it('429: понятный текст', async () => {
    fakeServer({ 'POST /api/auth/login': () => tooMany });
    const { wrapper } = await openApp('/login');

    await fill(wrapper, { email: 'user@example.test', password: PASSWORD });

    expect(errorOf(wrapper)).toBe('Слишком много попыток. Подождите немного и попробуйте снова.');
  });

  it('пустой пароль: подсказка, запроса нет', async () => {
    const requests = fakeServer({});
    const { wrapper } = await openApp('/login');

    await fill(wrapper, { email: 'user@example.test', password: '' });

    expect(errorOf(wrapper)).toBe('Введите почту и пароль.');
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(0);
  });

  it('удачный вход: кабинет, в шапке кнопка «Выйти»', async () => {
    serverWithSessionAfter('POST /api/auth/login');
    const { wrapper, router } = await openApp('/login');

    await fill(wrapper, { email: 'user@example.test', password: PASSWORD });

    expect(router.currentRoute.value.path).toBe('/');
    expect(wrapper.find('[data-test="logout"]').exists()).toBe(true);
  });

  it('ссылки на регистрацию и «забыли пароль»', async () => {
    fakeServer({});
    const { wrapper } = await openApp('/login');

    expect(wrapper.find('a[href="/register"]').exists()).toBe(true);
    expect(wrapper.find('a[href="/forgot-password"]').exists()).toBe(true);
  });
});

describe('«Забыли пароль»', () => {
  it('отправляет почту, ответ одинаковый для любой почты', async () => {
    const requests = fakeServer({ 'POST /api/auth/request-password-reset': () => emailSent });
    const { wrapper } = await openApp('/forgot-password');

    await fill(wrapper, { email: 'user@example.test' });

    expect(requests.at(-1)).toMatchObject({ body: { email: 'user@example.test' } });
    expect(wrapper.find('[data-test="info"]').text()).toBe(
      'Если такая почта зарегистрирована, мы отправили на неё ссылку. Ссылка действует 1 час.',
    );
  });

  it('429: понятный текст', async () => {
    fakeServer({ 'POST /api/auth/request-password-reset': () => tooMany });
    const { wrapper } = await openApp('/forgot-password');

    await fill(wrapper, { email: 'user@example.test' });

    expect(errorOf(wrapper)).toBe('Слишком много попыток. Подождите немного и попробуйте снова.');
  });
});

describe('новый пароль по ссылке', () => {
  it('токен убран из адреса сразу при открытии; новый пароль и токен в теле POST; затем кабинет', async () => {
    const requests = serverWithSessionAfter('POST /api/auth/reset-password');
    const { wrapper, router } = await openApp(`/reset-password#token=${LINK_TOKEN}`, {
      addressBar: true,
    });

    expect(window.location.href).not.toContain(LINK_TOKEN);
    expect(JSON.stringify(window.history.state)).not.toContain(LINK_TOKEN);

    await fill(wrapper, { password: PASSWORD });

    const reset = requests.find((request) => request.path === '/api/auth/reset-password');
    expect(reset?.body).toEqual({ token: LINK_TOKEN, password: PASSWORD });
    expect(router.currentRoute.value.path).toBe('/');
  });

  it('пароль короче 10 символов: подсказка, запроса нет', async () => {
    const requests = fakeServer({});
    const { wrapper } = await openApp(`/reset-password#token=${LINK_TOKEN}`, { addressBar: true });

    await fill(wrapper, { password: 'короткий' });

    expect(errorOf(wrapper)).toBe('Пароль не короче 10 символов.');
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(0);
  });

  it('ссылка устарела (400 invalid_token): свой текст и ссылка на новую', async () => {
    fakeServer({
      'POST /api/auth/reset-password': () => ({ status: 400, body: { error: 'invalid_token' } }),
    });
    const { wrapper } = await openApp(`/reset-password#token=${LINK_TOKEN}`, { addressBar: true });

    await fill(wrapper, { password: PASSWORD });

    expect(errorOf(wrapper)).toBe('Ссылка недействительна или устарела. Запросите новую.');
    expect(wrapper.find('a[href="/forgot-password"]').exists()).toBe(true);
  });

  it('без токена: формы нет, подсказка и ссылка на новую', async () => {
    fakeServer({});
    const { wrapper } = await openApp('/reset-password', { addressBar: true });

    expect(wrapper.find('form').exists()).toBe(false);
    expect(errorOf(wrapper)).toBe('В ссылке нет кода. Запросите новую ссылку.');
    expect(wrapper.find('a[href="/forgot-password"]').exists()).toBe(true);
  });
});

describe('выход', () => {
  it('«Выйти» в шапке: POST /api/auth/logout, страница входа, данных пользователя нет', async () => {
    let loggedIn = true;
    const requests = fakeServer({
      'GET /api/me': () => (loggedIn ? { body: meWith(ACCOUNT_A) } : unauthorized),
      'POST /api/auth/logout': () => {
        loggedIn = false;
        return ok;
      },
      'GET /health': health,
    });
    const { wrapper, router } = await openApp('/');
    expect(wrapper.text()).toContain('user@example.test');

    await wrapper.find('[data-test="logout"]').trigger('click');
    await flushPromises();

    expect(requests.at(-1)).toMatchObject({ method: 'POST', path: '/api/auth/logout' });
    expect(router.currentRoute.value.name).toBe('login');
    expect(wrapper.find('[data-test="logout"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('user@example.test');
  });

  it('сбой выхода: свой текст, остаётся в кабинете', async () => {
    fakeServer({
      'GET /api/me': () => ({ body: meWith(ACCOUNT_A) }),
      'POST /api/auth/logout': () => ({ status: 500, body: { error: 'internal_error' } }),
      'GET /health': health,
    });
    const { wrapper, router } = await openApp('/');

    await wrapper.find('[data-test="logout"]').trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.path).toBe('/');
    expect(wrapper.find('[data-test="header-error"]').text()).toBe(
      'На сервере произошла ошибка. Попробуйте позже.',
    );
  });
});

describe('сессия только в cookie', () => {
  it('после регистрации, подтверждения, входа и выхода localStorage и sessionStorage пусты', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    fakeServer({ 'POST /api/auth/register': () => emailSent });
    const first = await openApp('/register');
    await checkConsent(first.wrapper);
    await fill(first.wrapper, { email: 'user@example.test', password: PASSWORD });
    closeApps();

    serverWithSessionAfter('POST /api/auth/verify-email');
    await openApp(`/verify-email#token=${LINK_TOKEN}`, { addressBar: true });
    closeApps();

    forgetSession();
    serverWithSessionAfter('POST /api/auth/login');
    const third = await openApp('/login');
    await fill(third.wrapper, { email: 'user@example.test', password: PASSWORD });

    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
  });
});
