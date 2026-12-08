import { expect, test, type ConsoleMessage, type Page, type Request } from '@playwright/test';
import { API, fakeNetwork, settings, SITE, SITE_KEY, VISIT_CODE } from './fake-site.ts';

// TASK-023, tester: сквозные проверки в Chromium. Сеть подменяется перехватом
// (fake-site.ts), поздние маршруты этого файла перекрывают ранние.

const dialog = '[data-bh-widget] [role="dialog"]';
const settingsUrl = `${API}/api/widget/${SITE_KEY}/settings`;
const cors = { 'access-control-allow-origin': SITE, vary: 'Origin' };

type Problems = { errors: string[]; console: string[]; dialogs: string[] };

// Ошибки страницы, сообщения консоли и alert. Сообщения самого браузера о неудачной
// загрузке (Failed to load resource) пишет не виджет: они отбрасываются.
function watch(page: Page): Problems {
  const problems: Problems = { errors: [], console: [], dialogs: [] };
  page.on('pageerror', (error) => problems.errors.push(String(error)));
  page.on('console', (message: ConsoleMessage) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      const text = message.text();
      // Сообщения браузера о сети и CORS, не виджета.
      if (!text.startsWith('Failed to load resource') && !text.includes('CORS policy')) {
        problems.console.push(`${message.type()}: ${text}`);
      }
    }
  });
  page.on('dialog', (shown) => {
    problems.dialogs.push(shown.message());
    void shown.dismiss();
  });
  return problems;
}

function clean(): Problems {
  return { errors: [], console: [], dialogs: [] };
}

test.describe('tester-task-023: плохой ответ настроек, сеть недоступна', () => {
  const cases: [string, Parameters<Page['route']>[1]][] = [
    ['404', (route) => route.fulfill({ status: 404, headers: cors, json: { error: 'not_found' } })],
    ['429', (route) => route.fulfill({ status: 429, headers: cors, json: { error: 'rate' } })],
    ['500', (route) => route.fulfill({ status: 500, headers: cors, json: { error: 'internal' } })],
    ['200 не JSON', (route) => route.fulfill({ status: 200, headers: cors, body: '<html>oops' })],
    ['200 пустое тело', (route) => route.fulfill({ status: 200, headers: cors, body: '' })],
    [
      '200 огромный ответ (3 МБ)',
      (route) =>
        route.fulfill({
          status: 200,
          headers: cors,
          json: {
            ...settings,
            settings: {
              ...settings.settings,
              chooser: { title: 'x'.repeat(3_000_000), text: 't' },
            },
          },
        }),
    ],
    ['сеть недоступна', (route) => route.abort('internetdisconnected')],
  ];

  for (const [name, handler] of cases) {
    test(`${name}: виджета нет, ошибок страницы и консоли нет`, async ({ page, context }) => {
      await fakeNetwork(context);
      await context.route(settingsUrl, handler);
      const problems = watch(page);
      let done = false;
      const mark = (request: Request) => {
        if (request.url() === settingsUrl) {
          done = true;
        }
      };
      page.on('requestfinished', mark);
      page.on('requestfailed', mark);
      await page.goto(`${SITE}/`);
      await expect.poll(() => done).toBe(true);
      await page.waitForTimeout(500);
      await expect(page.locator('[data-bh-widget]')).toHaveCount(0);
      expect(problems).toEqual(clean());
    });
  }

  test('все адреса сервера недоступны (и скрипт загрузился): тихо', async ({ page, context }) => {
    await fakeNetwork(context);
    await context.route(`${API}/api/widget/**`, (route) => route.abort('connectionrefused'));
    const problems = watch(page);
    await page.goto(`${SITE}/`);
    await page.waitForTimeout(800);
    await expect(page.locator('[data-bh-widget]')).toHaveCount(0);
    expect(problems).toEqual(clean());
  });
});

test.describe('tester-task-023: хранилище браузера недоступно', () => {
  const scripts: [string, string][] = [
    [
      'localStorage бросает при обращении',
      `Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('denied', 'SecurityError'); } });`,
    ],
    [
      'запись в localStorage бросает',
      `Storage.prototype.setItem = function () { throw new DOMException('quota', 'QuotaExceededError'); };`,
    ],
    [
      'cookie отключены',
      `Object.defineProperty(Document.prototype, 'cookie', { configurable: true, get() { throw new DOMException('denied', 'SecurityError'); }, set() { throw new DOMException('denied', 'SecurityError'); } });`,
    ],
  ];

  for (const [name, init] of scripts) {
    test(`${name}: виджет работает, окно по таймеру и при уходе, ошибок нет`, async ({
      page,
      context,
    }) => {
      const recorded = await fakeNetwork(context);
      await context.addInitScript({ content: init });
      const problems = watch(page);
      await page.clock.install();
      await page.goto(`${SITE}/`);
      await expect(page.getByRole('button', { name: 'Написать нам' })).toBeVisible();
      await page.clock.runFor(61_000);
      await expect(page.locator(dialog)).toHaveAttribute('data-kind', 'timer');
      await page.keyboard.press('Escape');
      await page.mouse.move(400, 300);
      await page.mouse.move(400, -20);
      await expect(page.locator(dialog)).toHaveAttribute('data-kind', 'exit');
      await page.keyboard.press('Escape');
      await expect
        .poll(() => recorded.events)
        .toEqual([{ type: 'timer_show' }, { type: 'exit_show' }]);
      expect(problems).toEqual(clean());
    });
  }
});

test('tester-task-023: XSS в текстах настроек не выполняется в браузере', async ({
  page,
  context,
}) => {
  const payload = '<img src=x onerror=alert(1)>';
  const longPayload = `<script>alert(2)</script><img src=x onerror="alert(3)">javascript:alert(4)`;
  await fakeNetwork(context);
  await context.route(settingsUrl, (route) =>
    route.fulfill({
      status: 200,
      headers: cors,
      json: {
        ...settings,
        settings: {
          ...settings.settings,
          button: { ...settings.settings.button, content: 'text', text: payload },
          chooser: { title: longPayload, text: longPayload },
          timerPopup: { ...settings.settings.timerPopup, title: longPayload, text: longPayload },
          exitPopup: { ...settings.settings.exitPopup, title: longPayload, text: longPayload },
        },
      },
    }),
  );
  const problems = watch(page);
  await page.clock.install();
  await page.goto(`${SITE}/`);
  const fab = page.getByRole('button', { name: payload });
  await expect(fab).toHaveText(payload);
  await fab.click();
  await expect(page.locator(`${dialog} .title`)).toHaveText(longPayload);
  await page.keyboard.press('Escape');
  await page.clock.runFor(61_000);
  await expect(page.locator(dialog)).toHaveAttribute('data-kind', 'timer');
  await expect(page.locator(`${dialog} .text`)).toHaveText(longPayload);
  await page.keyboard.press('Escape');
  await page.mouse.move(400, 300);
  await page.mouse.move(400, -20);
  await expect(page.locator(dialog)).toHaveAttribute('data-kind', 'exit');
  await page.waitForTimeout(300);
  await expect(page.locator('[data-bh-widget] img, [data-bh-widget] script')).toHaveCount(0);
  expect(problems).toEqual(clean());
});

test('tester-task-023: заблокированное всплывающее окно: переход в той же вкладке с кодом', async ({
  page,
  context,
}) => {
  const recorded = await fakeNetwork(context);
  // Блокировщик окон: window.open возвращает null.
  await context.addInitScript({ content: 'window.open = function () { return null; };' });
  const problems = watch(page);
  await page.goto(`${SITE}/`);
  await page.getByRole('button', { name: 'Написать нам' }).click();
  await page.locator(`${dialog} .msg`).click();
  await page.waitForURL(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
  expect(recorded.botUrls).toEqual([`https://t.me/shop_bot?start=v_${VISIT_CODE}`]);
  expect(context.pages().length).toBe(1);
  expect(problems).toEqual(clean());
});

test('tester-task-023: вкладка бота без window.opener', async ({ page, context }) => {
  await fakeNetwork(context);
  await page.goto(`${SITE}/`);
  await page.getByRole('button', { name: 'Написать нам' }).click();
  const botTab = context.waitForEvent('page');
  await page.locator(`${dialog} .msg`).click();
  const tab = await botTab;
  await tab.waitForURL(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
  expect(await tab.evaluate(() => window.opener === null)).toBe(true);
});

test('tester-task-023: сервер визитов молчит: через 3 с переход без кода', async ({
  page,
  context,
}) => {
  const recorded = await fakeNetwork(context);
  await context.route(`${API}/api/widget/${SITE_KEY}/visits`, () => {
    // Не отвечаем: запрос отменит сам скрипт.
  });
  await page.goto(`${SITE}/`);
  await page.getByRole('button', { name: 'Написать нам' }).click();
  const botTab = context.waitForEvent('page');
  await page.locator(`${dialog} .msg`).click();
  const tab = await botTab;
  await tab.waitForURL('https://t.me/shop_bot', { timeout: 6000 });
  expect(recorded.botUrls).toEqual(['https://t.me/shop_bot']);
});

test('tester-task-023: запросы к серверу без cookie, тело text/plain, без своих заголовков', async ({
  page,
  context,
}) => {
  await fakeNetwork(context);
  // Cookie сервера сервиса и сайта есть в браузере: в запросы виджета они не должны попасть.
  await context.addCookies([
    {
      name: 'api_cookie',
      value: 'secret',
      domain: 'api.test',
      path: '/',
      secure: true,
      sameSite: 'None',
    },
    {
      name: 'site_cookie',
      value: 'secret',
      domain: 'site.test',
      path: '/',
      secure: true,
      sameSite: 'None',
    },
  ]);
  const requests: Request[] = [];
  page.on('request', (request) => {
    if (request.url().startsWith(`${API}/api/widget/`)) {
      requests.push(request);
    }
  });
  await page.goto(`${SITE}/`);
  await page.getByRole('button', { name: 'Написать нам' }).click();
  const botTab = context.waitForEvent('page');
  await page.locator(`${dialog} .msg`).click();
  await (await botTab).waitForURL(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);

  const paths = requests.map((request) => `${request.method()} ${new URL(request.url()).pathname}`);
  const base = `/api/widget/${SITE_KEY}`;
  expect(paths).toEqual(
    expect.arrayContaining([
      `POST ${base}/load`,
      `GET ${base}/settings`,
      `POST ${base}/events`,
      `POST ${base}/visits`,
    ]),
  );
  // Предзапросов OPTIONS нет: все запросы простые.
  expect(requests.filter((request) => request.method() === 'OPTIONS')).toEqual([]);
  for (const request of requests) {
    const headers = await request.allHeaders();
    expect(headers['cookie']).toBeUndefined();
    if (request.postData() !== null) {
      expect(headers['content-type']).toBe('text/plain;charset=UTF-8');
    }
    for (const name of Object.keys(headers)) {
      expect(name.startsWith('x-')).toBe(false);
    }
  }
});
