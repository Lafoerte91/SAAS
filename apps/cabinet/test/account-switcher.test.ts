import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { forgetSession } from '../src/session.ts';
import { ACCOUNT_A, ACCOUNT_B, fakeServer, meWith } from './helpers/fake-server.ts';
import { closeApps, openApp } from './helpers/open-app.ts';

// TASK-020: переключатель аккаунта в шапке. После переключения данные прежнего аккаунта
// сбрасываются: страница создаётся заново и запрашивает данные снова.

beforeEach(() => {
  forgetSession();
});

afterEach(() => {
  closeApps();
  vi.unstubAllGlobals();
});

function serverWithTwoAccounts(switchReply?: { status: number; body: unknown }) {
  return fakeServer({
    'GET /api/me': () => ({ body: meWith(ACCOUNT_A, [ACCOUNT_A, ACCOUNT_B]) }),
    'POST /api/me/current-account': () =>
      switchReply ?? { body: meWith(ACCOUNT_B, [ACCOUNT_A, ACCOUNT_B]) },
    'GET /health': () => ({ body: { status: 'ok' } }),
  });
}

describe('переключатель аккаунта', () => {
  it('один аккаунт: его название, без выбора', async () => {
    fakeServer({
      'GET /api/me': () => ({ body: meWith(ACCOUNT_A) }),
      'GET /health': () => ({ body: { status: 'ok' } }),
    });

    const { wrapper } = await openApp('/');

    const switcher = wrapper.find('[data-test="account-switcher"]');
    expect(switcher.text()).toContain('Аккаунт 1');
    expect(switcher.find('select').exists()).toBe(false);
  });

  it('несколько аккаунтов: выбор, текущий выбран', async () => {
    serverWithTwoAccounts();

    const { wrapper } = await openApp('/');

    const select = wrapper.find<HTMLSelectElement>('[data-test="account-select"]');
    expect(select.element.value).toBe(ACCOUNT_A);
    expect(select.findAll('option').map((option) => option.text())).toEqual([
      'Аккаунт 1',
      'Аккаунт 2',
    ]);
  });

  it('выбор другого аккаунта: запрос на сервер, страница создаётся заново и грузит данные снова', async () => {
    const requests = serverWithTwoAccounts();
    const { wrapper, router } = await openApp('/?tab=1');
    const healthBefore = requests.filter((request) => request.path === '/health').length;

    await wrapper.find('[data-test="account-select"]').setValue(ACCOUNT_B);
    await flushPromises();

    expect(requests.find((r) => r.path === '/api/me/current-account')?.body).toEqual({
      accountId: ACCOUNT_B,
    });
    const healthAfter = requests.filter((request) => request.path === '/health').length;
    expect(healthAfter).toBe(healthBefore + 1);
    expect(router.currentRoute.value.fullPath).toBe('/');
    expect(wrapper.find<HTMLSelectElement>('[data-test="account-select"]').element.value).toBe(
      ACCOUNT_B,
    );
  });

  it('сервер отказал (403): свой текст, выбран прежний аккаунт', async () => {
    serverWithTwoAccounts({ status: 403, body: { error: 'forbidden' } });
    const { wrapper } = await openApp('/');

    await wrapper.find('[data-test="account-select"]').setValue(ACCOUNT_B);
    await flushPromises();

    expect(wrapper.find('[data-test="header-error"]').text()).toBe('Нет доступа.');
    expect(wrapper.find<HTMLSelectElement>('[data-test="account-select"]').element.value).toBe(
      ACCOUNT_A,
    );
  });

  it('название аккаунта с разметкой выводится текстом', async () => {
    const me = meWith(ACCOUNT_A, [ACCOUNT_A, ACCOUNT_B]);
    const [first] = me.accounts;
    if (first !== undefined) {
      first.name = '<img src=x onerror=alert("xss_name")>';
    }
    fakeServer({
      'GET /api/me': () => ({ body: me }),
      'GET /health': () => ({ body: { status: 'ok' } }),
    });

    const { wrapper } = await openApp('/');

    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('[data-test="account-select"]').text()).toContain('xss_name');
  });
});
