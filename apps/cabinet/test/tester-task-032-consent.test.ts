import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, type VueWrapper } from '@vue/test-utils';
import { consentText } from '../src/consent-text.ts';
import { forgetSession } from '../src/session.ts';
import { fakeServer, type FakeHandler } from './helpers/fake-server.ts';
import { closeApps, openApp } from './helpers/open-app.ts';

// tester, TASK-032: галочка согласия в кабинете сверх тестов developer.

const PASSWORD = 'пароль-не-короче-10';
const emailSent = () => ({ body: { status: 'email_sent' } });
const settings =
  (privacyPolicyUrl: unknown, privacyPolicyVersion: unknown = '2026-12-09'): FakeHandler =>
  () => ({ body: { privacyPolicyUrl, privacyPolicyVersion } });

beforeEach(() => {
  forgetSession();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  closeApps();
  vi.unstubAllGlobals();
});

async function fillForm(wrapper: VueWrapper) {
  await wrapper.find('[data-test="email"]').setValue('user@example.test');
  await wrapper.find('[data-test="password"]').setValue(PASSWORD);
}

async function submit(wrapper: VueWrapper) {
  await wrapper.find('form').trigger('submit');
  await flushPromises();
}

const posts = (requests: ReturnType<typeof fakeServer>) =>
  requests.filter((request) => request.method === 'POST');

describe('tester-task-032: галочка согласия', () => {
  it('отметил и снял: запроса нет, текст про согласие', async () => {
    const requests = fakeServer({
      'GET /api/public-settings': settings('https://example.test/p'),
      'POST /api/auth/register': emailSent,
    });
    const { wrapper } = await openApp('/register');
    await fillForm(wrapper);
    const box = wrapper.find('[data-test="consent"]');
    await box.setValue(true);
    await box.setValue(false);

    await submit(wrapper);

    expect(posts(requests)).toHaveLength(0);
    expect(wrapper.find('[data-test="error"]').text()).toBe(consentText.required);
  });

  it('после ошибки «нет согласия» отметил галочку: запрос уходит с consent: true', async () => {
    const requests = fakeServer({
      'GET /api/public-settings': settings(null),
      'POST /api/auth/register': emailSent,
    });
    const { wrapper, router } = await openApp('/register');
    await fillForm(wrapper);
    await submit(wrapper);

    await wrapper.find('[data-test="consent"]').setValue(true);
    await submit(wrapper);

    expect(posts(requests)).toHaveLength(1);
    expect(posts(requests)[0]?.body).toEqual({
      email: 'user@example.test',
      password: PASSWORD,
      consent: true,
    });
    expect(router.currentRoute.value.path).toBe('/check-email');
  });

  it('галочка не отмечена и после загрузки настроек; доступна с клавиатуры', async () => {
    fakeServer({ 'GET /api/public-settings': settings('https://example.test/p') });
    const { wrapper } = await openApp('/register');
    await flushPromises();

    const box = wrapper.find('[data-test="consent"]').element as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(false);
    expect(box.tabIndex).not.toBe(-1);
    expect(box.hasAttribute('aria-hidden')).toBe(false);
  });

  it.each([
    ['http', 'http://example.test/p'],
    ['data:', 'data:text/html,<script>alert(1)</script>'],
    ['логин в адресе', 'https://u:p@example.test/p'],
    ['число', 42],
    ['поле отсутствует', undefined],
  ])('адрес %s: ссылки нет, регистрация работает', async (_l, url) => {
    const requests = fakeServer({
      'GET /api/public-settings': settings(url),
      'POST /api/auth/register': emailSent,
    });
    const { wrapper, router } = await openApp('/register');

    expect(wrapper.find('[data-test="policy-link"]').exists()).toBe(false);
    expect(wrapper.find('a[href^="http:"], a[href^="data:"]').exists()).toBe(false);
    await fillForm(wrapper);
    await wrapper.find('[data-test="consent"]').setValue(true);
    await submit(wrapper);

    expect(posts(requests).at(-1)?.body).toMatchObject({ consent: true });
    expect(router.currentRoute.value.path).toBe('/check-email');
  });

  it('сеть недоступна при загрузке настроек: ссылки нет, регистрация работает', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit = {}) => {
        if (path === '/api/public-settings') {
          throw new TypeError('Failed to fetch');
        }
        if (path === '/api/auth/register') {
          bodies.push(typeof init.body === 'string' ? JSON.parse(init.body) : undefined);
          return new Response(JSON.stringify({ status: 'email_sent' }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }),
    );
    const { wrapper, router } = await openApp('/register');

    expect(wrapper.find('[data-test="policy-link"]').exists()).toBe(false);
    await fillForm(wrapper);
    await wrapper.find('[data-test="consent"]').setValue(true);
    await submit(wrapper);

    expect(bodies).toEqual([{ email: 'user@example.test', password: PASSWORD, consent: true }]);
    expect(router.currentRoute.value.path).toBe('/check-email');
  });

  it('ссылка с https-адресом: ровно одна, только target и rel, текст — слова про политику', async () => {
    const url = 'https://example.test/privacy?v=1#top';
    fakeServer({ 'GET /api/public-settings': settings(url) });
    const { wrapper } = await openApp('/register');

    const links = wrapper.findAll('label a');
    expect(links).toHaveLength(1);
    expect(links[0]?.attributes('href')).toBe(url);
    expect(links[0]?.attributes('target')).toBe('_blank');
    expect(links[0]?.attributes('rel')?.split(/\s+/).sort()).toEqual(['noopener', 'noreferrer']);
    expect(links[0]?.text()).toBe(consentText.link);
  });

  it('сервер отклонил регистрацию (400): ошибка на странице, переход не происходит', async () => {
    fakeServer({
      'GET /api/public-settings': settings(null),
      'POST /api/auth/register': () => ({ status: 400, body: { error: 'validation_error' } }),
    });
    const { wrapper, router } = await openApp('/register');
    await fillForm(wrapper);
    await wrapper.find('[data-test="consent"]').setValue(true);

    await submit(wrapper);

    expect(wrapper.find('[data-test="error"]').exists()).toBe(true);
    expect(router.currentRoute.value.path).toBe('/register');
  });
});
