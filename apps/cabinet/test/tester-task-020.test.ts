import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory } from 'vue-router';
import { tokenFromHash } from '../src/link-token.ts';
import { safeReturnPath } from '../src/return-path.ts';
import { createAppRouter } from '../src/router.ts';
import { forgetSession } from '../src/session.ts';
import {
  ACCOUNT_A,
  ACCOUNT_B,
  LINK_TOKEN,
  fakeServer,
  meWith,
  unauthorized,
  type FakeReply,
} from './helpers/fake-server.ts';
import { closeApps, openApp } from './helpers/open-app.ts';

// tester, TASK-020: граничные случаи экранов входа. Сервер заменён заглушкой (fetch).

const PASSWORD = 'пароль-не-короче-10';
const ok = { body: { status: 'ok' } };
const health = () => ({ body: { status: 'ok' } });
const serverError: FakeReply = { status: 500, body: { error: 'internal_error' } };

beforeEach(() => {
  forgetSession();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  closeApps();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function errorOf(wrapper: VueWrapper): string {
  const error = wrapper.find('[data-test="error"]');
  return error.exists() ? error.text() : '';
}

function posts(requests: { method: string }[]) {
  return requests.filter((request) => request.method === 'POST');
}

// Токен нигде не остался: ни в адресе, ни в состоянии истории, ни на странице.
function expectTokenGone(wrapper: VueWrapper, token: string) {
  expect(window.location.href).not.toContain(token);
  expect(window.location.hash).toBe('');
  expect(JSON.stringify(window.history.state)).not.toContain(token);
  expect(wrapper.html()).not.toContain(token);
}

describe('токен из ссылки письма: tokenFromHash', () => {
  it('ровно 43 символа base64url: токен', () => {
    expect(tokenFromHash(`#token=${LINK_TOKEN}`)).toBe(LINK_TOKEN);
  });

  it.each([
    ['', 'пустая часть после #'],
    ['#', 'только #'],
    ['#token=', 'пустой токен'],
    ['#token', 'без знака ='],
    [`#token=${'A'.repeat(42)}`, '42 символа'],
    [`#token=${'A'.repeat(44)}`, '44 символа'],
    [`#token=${'A'.repeat(10_000)}`, 'очень длинный'],
    [`#token=${'A'.repeat(42)}+`, 'символ + (не base64url)'],
    [`#token=${'A'.repeat(42)}/`, 'символ /'],
    [`#token=${'A'.repeat(42)}=`, 'символ ='],
    [`#token=${'A'.repeat(42)}%00`, 'нулевой символ'],
    [`#token=${'A'.repeat(42)}%0A`, 'перевод строки'],
    [`#token=${LINK_TOKEN} `, 'пробел в конце'],
    [`#t=${LINK_TOKEN}`, 'другое имя параметра'],
    [`#TOKEN=${LINK_TOKEN}`, 'имя в другом регистре'],
  ])('%j (%s): null', (hash) => {
    expect(tokenFromHash(hash)).toBeNull();
  });
});

describe('страница подтверждения почты: неверный токен на сервер не уходит', () => {
  it.each([
    ['#token=', 'пустой'],
    [`#token=${'A'.repeat(42)}`, 'короткий'],
    [`#token=${'A'.repeat(5000)}`, 'слишком длинный'],
    ['#token=%3Cscript%3Ealert(1)%3C%2Fscript%3E', 'разметка'],
  ])('%s (%s): запроса нет, своя подсказка, адрес очищен', async (hash) => {
    const requests = fakeServer({});

    const { wrapper } = await openApp(`/verify-email${hash}`, { addressBar: true });

    expect(posts(requests)).toHaveLength(0);
    expect(errorOf(wrapper)).toBe(
      'В ссылке нет кода подтверждения. Откройте ссылку из письма целиком.',
    );
    expect(window.location.hash).toBe('');
    expect(wrapper.html()).not.toContain('<script>');
  });

  it('лишние параметры после # тоже убираются из адреса', async () => {
    serverWithSessionAfter('POST /api/auth/verify-email');

    await openApp(`/verify-email#token=${LINK_TOKEN}&utm=1`, { addressBar: true });

    expect(window.location.href).not.toContain(LINK_TOKEN);
    expect(window.location.hash).toBe('');
  });
});

describe('страница подтверждения почты: ошибка сервера не возвращает токен в адрес', () => {
  it.each([
    ['500', () => serverError],
    ['429', (): FakeReply => ({ status: 429, body: { error: 'too_many_requests' } })],
    ['ответ не JSON', (): FakeReply => ({ status: 502, body: '<html>bad gateway</html>' })],
  ])(
    '%s: свой текст, токена нет ни в адресе, ни в истории, ни на странице',
    async (_name, reply) => {
      const requests = fakeServer({ 'POST /api/auth/verify-email': reply });

      const { wrapper, router } = await openApp(`/verify-email#token=${LINK_TOKEN}`, {
        addressBar: true,
      });

      const verify = requests.find((request) => request.path === '/api/auth/verify-email');
      expect(verify?.body).toEqual({ token: LINK_TOKEN });
      expect(verify?.href).not.toContain(LINK_TOKEN);
      expect(errorOf(wrapper)).not.toBe('');
      expect(errorOf(wrapper)).not.toContain('bad gateway');
      expect(router.currentRoute.value.fullPath).toBe('/verify-email');
      expectTokenGone(wrapper, LINK_TOKEN);
    },
  );

  it('нет связи с сервером: свой текст, токена в адресе нет', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch: internal_detail');
      }),
    );

    const { wrapper } = await openApp(`/verify-email#token=${LINK_TOKEN}`, { addressBar: true });

    expect(errorOf(wrapper)).toBe('Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.');
    expect(wrapper.text()).not.toContain('internal_detail');
    expectTokenGone(wrapper, LINK_TOKEN);
  });

  it('после ошибки переход по ссылке и «назад»: адрес без токена', async () => {
    fakeServer({ 'POST /api/auth/verify-email': () => serverError });
    const { wrapper, router } = await openApp(`/verify-email#token=${LINK_TOKEN}`, {
      addressBar: true,
    });

    await router.push('/check-email');
    await flushPromises();
    router.back();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await flushPromises();

    expect(window.location.href).not.toContain(LINK_TOKEN);
    expect(JSON.stringify(window.history.state)).not.toContain(LINK_TOKEN);
    expect(wrapper.html()).not.toContain(LINK_TOKEN);
  });
});

describe('страница нового пароля: граничные случаи токена', () => {
  it.each([
    ['#token=', 'пустой'],
    [`#token=${'A'.repeat(44)}`, 'длиннее 43'],
    [`#token=${'A'.repeat(5000)}`, 'слишком длинный'],
  ])('%s (%s): формы нет, запроса нет, адрес очищен', async (hash) => {
    const requests = fakeServer({});

    const { wrapper } = await openApp(`/reset-password${hash}`, { addressBar: true });

    expect(wrapper.find('form').exists()).toBe(false);
    expect(posts(requests)).toHaveLength(0);
    expect(errorOf(wrapper)).toBe('В ссылке нет кода. Запросите новую ссылку.');
    expect(window.location.hash).toBe('');
  });

  it('ошибка сервера при сохранении: свой текст, токен в адрес и на страницу не вернулся', async () => {
    fakeServer({ 'POST /api/auth/reset-password': () => serverError });
    const { wrapper, router } = await openApp(`/reset-password#token=${LINK_TOKEN}`, {
      addressBar: true,
    });

    await wrapper.find('[data-test="password"]').setValue(PASSWORD);
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(errorOf(wrapper)).toBe('На сервере произошла ошибка. Попробуйте позже.');
    expect(router.currentRoute.value.fullPath).toBe('/reset-password');
    expectTokenGone(wrapper, LINK_TOKEN);
  });

  it('пароль слишком длинный: подсказка, запроса нет', async () => {
    const requests = fakeServer({});
    const { wrapper } = await openApp(`/reset-password#token=${LINK_TOKEN}`, { addressBar: true });

    await wrapper.find('[data-test="password"]').setValue('я'.repeat(5000));
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(posts(requests)).toHaveLength(0);
    expect(errorOf(wrapper)).toBe('Пароль слишком длинный.');
  });
});

describe('safeReturnPath: обходы проверки', () => {
  const router = createAppRouter(createMemoryHistory());

  it.each([
    ['/%2F%2Fevil.example', 'закодированные косые'],
    ['/%2f%2fevil.example', 'закодированные косые, нижний регистр'],
    ['/%5Cevil.example', 'закодированная обратная косая'],
    ['/%5C%5Cevil.example', 'две закодированные обратные косые'],
    ['/\t/evil.example', 'табуляция между косыми'],
    ['/\r/evil.example', 'возврат каретки'],
    ['/\u0000/evil.example', 'нулевой символ'],
    ['/\u007f/evil.example', 'символ DEL'],
    ['/%09/evil.example', 'закодированная табуляция'],
    ['/／/evil.example', 'полноширинная косая'],
    ['/∕evil.example', 'знак деления-косая'],
    ['/⁄evil.example', 'дробная косая'],
    ['／／evil.example', 'две полноширинные косые в начале'],
    ['/..//evil.example', 'точки и две косые'],
    ['/../evil.example', 'шаг вверх'],
    ['/./', 'точка'],
    ['/%2e%2e/%2e%2e/', 'закодированные точки'],
    ['/@evil.example', '@ после косой'],
    ['/javascript:alert(1)', 'javascript: после косой'],
    ['JAVASCRIPT:alert(1)', 'javascript: в верхнем регистре'],
    ['data:text/html,<script>alert(1)</script>', 'data:'],
    ['//evil.example/%2F..', 'две косые и обход'],
    ['/\\/evil.example', 'косая, обратная, косая'],
  ])('%j (%s): на главную', (next) => {
    expect(safeReturnPath(router, next)).toBe('/');
  });

  it.each([
    '/login',
    '/login?next=/',
    '/register',
    '/check-email',
    '/verify-email',
    '/forgot-password',
    '/reset-password',
    '/reset-password#token=x',
  ])('открытая страница %s: на главную', (next) => {
    expect(safeReturnPath(router, next)).toBe('/');
  });

  it.each(['/net-takoy-stranicy', '/dev/letters', '/api/me', '/health', '/index.html'])(
    'несуществующий путь кабинета %s: на главную',
    (next) => {
      expect(safeReturnPath(router, next)).toBe('/');
    },
  );

  it('своя закрытая страница с параметром и якорем: возвращается на тот же сайт', () => {
    const result = safeReturnPath(router, '/?next=//evil.example#x');
    expect(result.startsWith('/')).toBe(true);
    expect(result.startsWith('//')).toBe(false);
    expect(router.resolve(result).meta.requiresAuth).toBe(true);
  });

  it('очень длинная строка: на главную или свой путь, без исключения', () => {
    expect(() => safeReturnPath(router, '/' + 'a'.repeat(100_000))).not.toThrow();
    expect(safeReturnPath(router, '/' + 'a'.repeat(100_000))).toBe('/');
  });
});

// Сервер, на котором после указанного запроса появляется сессия.
function serverWithSessionAfter(route: string, extra: Record<string, () => FakeReply> = {}) {
  let loggedIn = false;
  return fakeServer({
    'GET /api/me': () => (loggedIn ? { body: meWith(ACCOUNT_A) } : unauthorized),
    [route]: () => {
      loggedIn = true;
      return ok;
    },
    'GET /health': health,
    ...extra,
  });
}

async function submitLogin(wrapper: VueWrapper, email = 'user@example.test') {
  await wrapper.find('[data-test="email"]').setValue(email);
  await wrapper.find('[data-test="password"]').setValue(PASSWORD);
  await wrapper.find('form').trigger('submit');
  await flushPromises();
}

describe('страница входа: next с обходами', () => {
  it.each([
    '/%2F%2Fevil.example',
    '/／/evil.example',
    '/..//evil.example',
    '/register',
    '/verify-email',
  ])('next=%s: после входа на главную', async (next) => {
    serverWithSessionAfter('POST /api/auth/login');
    const { wrapper, router } = await openApp(`/login?next=${encodeURIComponent(next)}`);

    await submitLogin(wrapper);

    expect(router.currentRoute.value.fullPath).toBe('/');
    expect(wrapper.find('h1').text()).toBe('Кабинет');
  });

  it('next дважды (массив): после входа на главную', async () => {
    serverWithSessionAfter('POST /api/auth/login');
    const { wrapper, router } = await openApp('/login?next=/&next=//evil.example');

    await submitLogin(wrapper);

    expect(router.currentRoute.value.fullPath).toBe('/');
  });
});

describe('переключение аккаунта сбрасывает данные страницы', () => {
  function serverWithSwitch(options: { healthAfterSwitch: FakeReply; switchReply?: FakeReply }) {
    let switched = false;
    return fakeServer({
      'GET /api/me': () => ({
        body: meWith(switched ? ACCOUNT_B : ACCOUNT_A, [ACCOUNT_A, ACCOUNT_B]),
      }),
      'POST /api/me/current-account': () => {
        const reply = options.switchReply ?? { body: meWith(ACCOUNT_B, [ACCOUNT_A, ACCOUNT_B]) };
        switched = (reply.status ?? 200) === 200;
        return reply;
      },
      'GET /health': () => (switched ? options.healthAfterSwitch : health()),
    });
  }

  it('данные страницы прежнего аккаунта не остаются: показан новый ответ сервера', async () => {
    serverWithSwitch({ healthAfterSwitch: serverError });
    const { wrapper } = await openApp('/');
    expect(wrapper.text()).toContain('Сервер доступен');

    await wrapper.find('[data-test="account-select"]').setValue(ACCOUNT_B);
    await flushPromises();

    expect(wrapper.text()).not.toContain('Сервер доступен');
    expect(wrapper.text()).toContain('Сервер недоступен');
  });

  it('пока новые данные не пришли, прежние не показываются', async () => {
    let releaseHealth: (() => void) | undefined;
    let switched = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        if (method === 'GET' && path === '/api/me') {
          return new Response(JSON.stringify(meWith(ACCOUNT_A, [ACCOUNT_A, ACCOUNT_B])));
        }
        if (method === 'POST' && path === '/api/me/current-account') {
          switched = true;
          return new Response(JSON.stringify(meWith(ACCOUNT_B, [ACCOUNT_A, ACCOUNT_B])));
        }
        if (path === '/health' && switched) {
          await new Promise<void>((resolve) => {
            releaseHealth = resolve;
          });
        }
        return new Response(JSON.stringify({ status: 'ok' }));
      }),
    );
    const { wrapper } = await openApp('/');
    expect(wrapper.text()).toContain('Сервер доступен');

    await wrapper.find('[data-test="account-select"]').setValue(ACCOUNT_B);
    await flushPromises();

    expect(wrapper.text()).not.toContain('Сервер доступен');
    expect(wrapper.text()).toContain('Проверяем сервер…');
    releaseHealth?.();
    await flushPromises();
    expect(wrapper.text()).toContain('Сервер доступен');
  });

  it('в шапке после переключения название нового аккаунта', async () => {
    serverWithSwitch({ healthAfterSwitch: health() });
    const { wrapper } = await openApp('/');

    await wrapper.find('[data-test="account-select"]').setValue(ACCOUNT_B);
    await flushPromises();

    const select = wrapper.find<HTMLSelectElement>('[data-test="account-select"]');
    expect(select.element.value).toBe(ACCOUNT_B);
    const element = select.element;
    expect(element.options[element.selectedIndex]?.textContent?.trim()).toBe('Аккаунт 2');
  });

  // TASK-021: ответ 401 при переключении теперь ведёт на вход (общая обработка 401,
  // тест в sites-pages.test.ts и ниже), поэтому случай 401 вынесен в отдельный тест.
  it('сбой переключения (401, сессия истекла): переход на вход, сессия в памяти сброшена', async () => {
    serverWithSwitch({ healthAfterSwitch: serverError, switchReply: unauthorized });
    const { wrapper, router } = await openApp('/');

    await wrapper.find('[data-test="account-select"]').setValue(ACCOUNT_B);
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('login');
    expect(router.currentRoute.value.query['next']).toBe('/');
    expect(wrapper.find('[data-test="account-select"]').exists()).toBe(false);
  });

  it.each([
    [
      '429',
      { status: 429, body: { error: 'too_many_requests' } },
      'Слишком много попыток. Подождите немного и попробуйте снова.',
    ],
    ['500', serverError, 'На сервере произошла ошибка. Попробуйте позже.'],
    [
      'ответ не по схеме',
      { body: { unexpected: true } },
      'Сервер прислал непонятный ответ. Попробуйте позже.',
    ],
  ])('сбой переключения (%s): свой текст, данные страницы прежние', async (_name, reply, text) => {
    const requests = serverWithSwitch({ healthAfterSwitch: serverError, switchReply: reply });
    const { wrapper } = await openApp('/');
    const healthBefore = requests.filter((request) => request.path === '/health').length;

    await wrapper.find('[data-test="account-select"]').setValue(ACCOUNT_B);
    await flushPromises();

    expect(wrapper.find('[data-test="header-error"]').text()).toBe(text);
    expect(wrapper.find<HTMLSelectElement>('[data-test="account-select"]').element.value).toBe(
      ACCOUNT_A,
    );
    expect(requests.filter((request) => request.path === '/health').length).toBe(healthBefore);
  });

  it('нет связи при переключении: свой текст, текст браузера не показан', async () => {
    let online = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string) => {
        if (!online) {
          throw new TypeError('NetworkError internal_detail');
        }
        if (path === '/api/me') {
          return new Response(JSON.stringify(meWith(ACCOUNT_A, [ACCOUNT_A, ACCOUNT_B])));
        }
        return new Response(JSON.stringify({ status: 'ok' }));
      }),
    );
    const { wrapper } = await openApp('/');
    online = false;

    await wrapper.find('[data-test="account-select"]').setValue(ACCOUNT_B);
    await flushPromises();

    expect(wrapper.find('[data-test="header-error"]').text()).toBe(
      'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.',
    );
    expect(wrapper.text()).not.toContain('internal_detail');
  });
});

describe('выход очищает сессию в памяти', () => {
  it('после выхода закрытая страница снова спрашивает сервер и ведёт на вход', async () => {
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

    await wrapper.find('[data-test="logout"]').trigger('click');
    await flushPromises();
    const meBefore = requests.filter((request) => request.path === '/api/me').length;
    await router.push('/');
    await flushPromises();

    expect(requests.filter((request) => request.path === '/api/me').length).toBe(meBefore + 1);
    expect(router.currentRoute.value.name).toBe('login');
    expect(wrapper.text()).not.toContain('user@example.test');
    expect(wrapper.find('[data-test="account-switcher"]').text()).toBe('');
  });

  it('после выхода «Подтвердите почту» не показывает почту прежнего входа', async () => {
    let loggedIn = false;
    let loginAttempt = 0;
    fakeServer({
      'GET /api/me': () => (loggedIn ? { body: meWith(ACCOUNT_A) } : unauthorized),
      'POST /api/auth/login': () => {
        loginAttempt += 1;
        if (loginAttempt === 1) {
          return { status: 403, body: { error: 'email_not_verified' } };
        }
        loggedIn = true;
        return ok;
      },
      'POST /api/auth/logout': () => {
        loggedIn = false;
        return ok;
      },
      'GET /health': health,
    });
    const { wrapper, router } = await openApp('/login');
    await submitLogin(wrapper, 'secret-person@example.test');
    await submitLogin(wrapper, 'user@example.test');
    expect(router.currentRoute.value.path).toBe('/');

    await wrapper.find('[data-test="logout"]').trigger('click');
    await flushPromises();
    await router.push('/check-email');
    await flushPromises();

    expect(wrapper.text()).not.toContain('secret-person@example.test');
    expect(wrapper.find('[data-test="email"]').exists()).toBe(true);
  });

  it('выход: localStorage и sessionStorage не тронуты', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    fakeServer({
      'GET /api/me': () => ({ body: meWith(ACCOUNT_A, [ACCOUNT_A, ACCOUNT_B]) }),
      'POST /api/me/current-account': () => ({ body: meWith(ACCOUNT_B, [ACCOUNT_A, ACCOUNT_B]) }),
      'POST /api/auth/logout': () => ok,
      'GET /health': health,
    });
    const { wrapper } = await openApp('/');

    await wrapper.find('[data-test="account-select"]').setValue(ACCOUNT_B);
    await flushPromises();
    await wrapper.find('[data-test="logout"]').trigger('click');
    await flushPromises();

    expect(setItem).not.toHaveBeenCalled();
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });
});
