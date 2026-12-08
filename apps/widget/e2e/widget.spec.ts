import { devices, expect, test } from '@playwright/test';
import { CLIENT_ID, fakeNetwork, SITE, VISIT_CODE, type Recorded } from './fake-site.ts';

// Сквозные тесты виджета в Chromium (ТЗ 13): кнопка, окно по таймеру один раз,
// окно при уходе, переход в мессенджер с кодом.

let recorded: Recorded;

test.beforeEach(async ({ context }) => {
  recorded = await fakeNetwork(context);
});

// Playwright ищет по CSS и внутри открытого Shadow DOM виджета.
const dialog = '[data-bh-widget] [role="dialog"]';

test('кнопка открывает окно выбора; сигнал загрузки, событие и цель Метрики', async ({ page }) => {
  await page.goto(`${SITE}/`);
  const fab = page.getByRole('button', { name: 'Написать нам' });
  await fab.click();
  await expect(page.locator(dialog)).toHaveAttribute('data-kind', 'chooser');
  await expect(page.locator(`${dialog} .title`)).toHaveText('Напишите нам');
  expect(recorded.loads).toBe(1);
  await expect.poll(() => recorded.events).toEqual([{ type: 'open' }]);
  const goals = await page.evaluate(() => Reflect.get(window, 'ymCalls'));
  expect(goals).toContainEqual([12345678, 'reachGoal', 'bh_widget_open']);
  await page.keyboard.press('Escape');
  await expect(page.locator(dialog)).toHaveCount(0);
});

test('окно по таймеру показывается один раз на посетителя', async ({ page }) => {
  await page.clock.install();
  await page.goto(`${SITE}/`);
  await expect(page.getByRole('button', { name: 'Написать нам' })).toBeVisible();
  await page.clock.runFor(61_000);
  await expect(page.locator(dialog)).toHaveAttribute('data-kind', 'timer');
  await expect.poll(() => recorded.events).toContainEqual({ type: 'timer_show' });
  await page.getByRole('button', { name: 'Закрыть' }).click();

  await page.goto(`${SITE}/other-page`);
  await expect(page.getByRole('button', { name: 'Написать нам' })).toBeVisible();
  await page.clock.runFor(5 * 60_000);
  await expect(page.locator(dialog)).toHaveCount(0);
});

test('окно при уходе: курсор за верх окна, один раз за визит', async ({ page }) => {
  await page.goto(`${SITE}/`);
  await expect(page.getByRole('button', { name: 'Написать нам' })).toBeVisible();
  await page.mouse.move(400, 300);
  await page.mouse.move(400, -20);
  await expect(page.locator(dialog)).toHaveAttribute('data-kind', 'exit');
  await expect.poll(() => recorded.events).toContainEqual({ type: 'exit_show' });
  await page.keyboard.press('Escape');
  await expect(page.locator(dialog)).toHaveCount(0);

  await page.mouse.move(400, 300);
  await page.mouse.move(400, -20);
  await page.waitForTimeout(300);
  await expect(page.locator(dialog)).toHaveCount(0);
});

test('компьютер: переход в Telegram с кодом визита в новой вкладке', async ({ page, context }) => {
  await page.goto(`${SITE}/?utm_source=yandex&yclid=777`);
  await page.getByRole('button', { name: 'Написать нам' }).click();
  const botTab = context.waitForEvent('page');
  await page.locator(`${dialog} .msg`).click();
  const tab = await botTab;
  await tab.waitForURL(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
  expect(recorded.botUrls).toEqual([`https://t.me/shop_bot?start=v_${VISIT_CODE}`]);
  expect(recorded.visits).toEqual([
    expect.objectContaining({
      platform: 'telegram',
      clientId: CLIENT_ID,
      utmSource: 'yandex',
      yclid: '777',
      landingUrl: `${SITE}/?utm_source=yandex&yclid=777`,
      pageUrl: `${SITE}/?utm_source=yandex&yclid=777`,
    }),
  ]);
  // Страница сайта осталась на месте.
  expect(page.url()).toBe(`${SITE}/?utm_source=yandex&yclid=777`);
});

test.describe('телефон', () => {
  // Телефон в Chromium: касания и мобильный режим, без смены браузера (Pixel 7).
  const phone = devices['Pixel 7'];
  test.use({
    viewport: phone.viewport,
    userAgent: phone.userAgent,
    deviceScaleFactor: phone.deviceScaleFactor,
    isMobile: phone.isMobile,
    hasTouch: phone.hasTouch,
  });

  test('переход в Telegram с кодом в той же вкладке', async ({ page }) => {
    await page.goto(`${SITE}/`);
    await page.getByRole('button', { name: 'Написать нам' }).click();
    await page.locator(`${dialog} .msg`).click();
    await page.waitForURL(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
    expect(recorded.botUrls).toEqual([`https://t.me/shop_bot?start=v_${VISIT_CODE}`]);
  });
});
