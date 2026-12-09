import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, type VueWrapper } from '@vue/test-utils';
import { consentText } from '../src/consent-text.ts';
import { forgetSession } from '../src/session.ts';
import { fakeServer, type FakeHandler } from './helpers/fake-server.ts';
import { closeApps, openApp } from './helpers/open-app.ts';

// TASK-032: галочка согласия с политикой обработки данных на странице регистрации.

const PASSWORD = 'пароль-не-короче-10';
const POLICY_URL = 'https://example.test/privacy';
const emailSent = () => ({ body: { status: 'email_sent' } });
const settings =
  (privacyPolicyUrl: string | null): FakeHandler =>
  () => ({ body: { privacyPolicyUrl, privacyPolicyVersion: '2026-12-09' } });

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

describe('регистрация: согласие с политикой', () => {
  it('галочка по умолчанию не отмечена, связана с подписью, текст согласия', async () => {
    fakeServer({ 'GET /api/public-settings': settings(POLICY_URL) });
    const { wrapper } = await openApp('/register');

    const box = wrapper.find('[data-test="consent"]');
    expect(box.attributes('type')).toBe('checkbox');
    expect((box.element as HTMLInputElement).checked).toBe(false);
    // Подпись связана с галочкой: галочка внутри label, щелчок по тексту её отмечает.
    expect(box.element.closest('label')).not.toBeNull();
    const label = box.element.closest('label');
    expect(label?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      `${consentText.before}${consentText.link}`.replace(/\s+/g, ' ').trim(),
    );
  });

  it('без галочки: понятный текст, запроса регистрации нет', async () => {
    const requests = fakeServer({
      'GET /api/public-settings': settings(POLICY_URL),
      'POST /api/auth/register': emailSent,
    });
    const { wrapper, router } = await openApp('/register');
    await fillForm(wrapper);

    await submit(wrapper);

    expect(wrapper.find('[data-test="error"]').text()).toBe(consentText.required);
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(0);
    expect(router.currentRoute.value.path).toBe('/register');
  });

  it('с галочкой: в запросе consent: true, переход на «Подтвердите почту»', async () => {
    const requests = fakeServer({
      'GET /api/public-settings': settings(POLICY_URL),
      'POST /api/auth/register': emailSent,
    });
    const { wrapper, router } = await openApp('/register');
    await fillForm(wrapper);
    await wrapper.find('[data-test="consent"]').setValue(true);

    await submit(wrapper);

    expect(requests.at(-1)).toMatchObject({
      method: 'POST',
      path: '/api/auth/register',
      body: { email: 'user@example.test', password: PASSWORD, consent: true },
    });
    expect(router.currentRoute.value.path).toBe('/check-email');
  });

  it('ссылка на политику: адрес из настроек сервера, новая вкладка, noopener noreferrer', async () => {
    fakeServer({ 'GET /api/public-settings': settings(POLICY_URL) });
    const { wrapper } = await openApp('/register');

    const link = wrapper.find('[data-test="policy-link"]');
    expect(link.element.tagName).toBe('A');
    expect(link.attributes('href')).toBe(POLICY_URL);
    expect(link.attributes('target')).toBe('_blank');
    expect(link.attributes('rel')).toBe('noopener noreferrer');
    expect(link.text()).toBe(consentText.link);
  });

  it.each([
    ['адрес не задан', settings(null)],
    ['адрес не https', settings('javascript:alert(1)')],
    ['адрес не получен', () => ({ status: 500, body: { error: 'internal_error' } })],
  ])('%s: галочка без ссылки, регистрация работает', async (_name, handler) => {
    const requests = fakeServer({
      'GET /api/public-settings': handler,
      'POST /api/auth/register': emailSent,
    });
    const { wrapper, router } = await openApp('/register');

    expect(wrapper.find('[data-test="policy-link"]').exists()).toBe(false);
    expect(wrapper.find('form').text()).toContain(consentText.link);
    await fillForm(wrapper);
    await wrapper.find('[data-test="consent"]').setValue(true);
    await submit(wrapper);

    expect(requests.at(-1)?.body).toMatchObject({ consent: true });
    expect(router.currentRoute.value.path).toBe('/check-email');
  });
});
