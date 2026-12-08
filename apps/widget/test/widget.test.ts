import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WidgetSettings } from '@saas/shared';
import { startWidget, type WidgetHandle } from '../src/widget.ts';
import {
  API,
  COUNTER,
  eventsSent,
  find,
  goalsSent,
  mouseLeavesTop,
  openWindowKind,
  pressEscape,
  settingsWith,
  shadow,
  SITE_KEY,
  stubMetrika,
  stubPhone,
  stubServer,
  VISIT_CODE,
} from './helpers.ts';

// Скрипт виджета на странице сайта (ТЗ 7.1–7.5) с заглушками сервера и Метрики.

const MINUTE = 60_000;
const START = new Date('2026-12-07T10:00:00Z');

let widgets: WidgetHandle[] = [];

// Загрузка страницы сайта со скриптом виджета.
async function loadPage(): Promise<WidgetHandle> {
  const widget = await startWidget({ siteKey: SITE_KEY, apiOrigin: API });
  widgets.push(widget);
  return widget;
}

// Посетитель ушёл со страницы: обработчики старой страницы больше не работают.
function leavePage(): void {
  for (const widget of widgets) {
    widget?.stop();
  }
  widgets = [];
}

function clearCookies(): void {
  for (const part of document.cookie.split(';')) {
    const name = part.split('=')[0]?.trim();
    if (name) {
      document.cookie = `${name}=; max-age=0; path=/`;
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  localStorage.clear();
  clearCookies();
  stubPhone(false);
});

afterEach(() => {
  leavePage();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('загрузка', () => {
  it('сигнал загрузки и настройки: без cookie, без своих заголовков (простой запрос CORS)', async () => {
    const calls = stubServer();
    await loadPage();
    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ['POST', `${API}/api/widget/${SITE_KEY}/load`],
      ['GET', `${API}/api/widget/${SITE_KEY}/settings`],
    ]);
    for (const call of calls) {
      expect(call.init.credentials).toBe('omit');
      expect(call.init.headers).toBeUndefined();
    }
    expect(find('.fab').getAttribute('aria-label')).toBe('Написать нам');
  });

  it('неверные настройки, ошибка сервера или сети: виджета нет, исключений нет', async () => {
    const broken = [
      { status: 200, body: settingsWith((s) => (s.button.color = 'red')) },
      { status: 200, body: { settings: {} } },
      { status: 200, body: 'не JSON-объект' },
      { status: 404, body: { error: 'not_found' } },
      { status: 500, body: settingsWith() },
      'network-error' as const,
    ];
    for (const reply of broken) {
      stubServer({ settings: reply });
      await expect(loadPage()).resolves.toBeNull();
      expect(document.querySelector('[data-bh-widget]')).toBeNull();
    }
  });

  it('нет мессенджера с именем бота (боты ещё не подключены, MAX): виджета нет', async () => {
    for (const messengers of [
      [],
      [{ platform: 'telegram' }],
      [{ platform: 'max', username: 'shop_max_bot' }],
    ]) {
      stubServer({
        settings: { status: 200, body: { ...(settingsWith() as object), messengers } },
      });
      await expect(loadPage()).resolves.toBeNull();
      expect(document.querySelector('[data-bh-widget]')).toBeNull();
    }
  });

  it('показ на компьютерах и телефонах по настройкам', async () => {
    stubServer({
      settings: { status: 200, body: settingsWith((s) => (s.button.showOnDesktop = false)) },
    });
    await expect(loadPage()).resolves.toBeNull();

    stubPhone(true);
    stubServer({
      settings: { status: 200, body: settingsWith((s) => (s.button.showOnMobile = false)) },
    });
    await expect(loadPage()).resolves.toBeNull();

    stubServer({
      settings: { status: 200, body: settingsWith((s) => (s.button.showOnDesktop = false)) },
    });
    await expect(loadPage()).resolves.not.toBeNull();
  });
});

describe('кнопка и окно выбора', () => {
  it('угол, отступы, цвет и текст на кнопке из настроек', async () => {
    stubServer({
      settings: {
        status: 200,
        body: settingsWith((s) => {
          s.button = { ...s.button, corner: 'bottom-left', offsetX: 30, offsetY: 40 };
          s.button.color = '#FF7300';
          s.button.content = 'text';
          s.button.text = 'Задать вопрос';
        }),
      },
    });
    await loadPage();
    const root = find('.bh');
    expect(root.classList.contains('left')).toBe(true);
    expect(root.style.getPropertyValue('--bh-x')).toBe('30px');
    expect(root.style.getPropertyValue('--bh-y')).toBe('40px');
    expect(root.style.getPropertyValue('--bh-accent')).toBe('#FF7300');
    expect(find('.fab-text').textContent).toBe('Задать вопрос');
  });

  it('клик по кнопке открывает окно выбора: событие open и цель bh_widget_open', async () => {
    const calls = stubServer();
    const ym = stubMetrika();
    await loadPage();
    find('.fab').click();
    expect(openWindowKind()).toBe('chooser');
    expect(find('.title').textContent).toBe('Напишите нам');
    expect(find('.msg').textContent).toContain('Telegram');
    expect(find('.fab').getAttribute('aria-expanded')).toBe('true');
    expect(eventsSent(calls)).toEqual([{ type: 'open' }]);
    expect(goalsSent(ym)).toEqual(['bh_widget_open']);
    expect(ym).toHaveBeenCalledWith(Number(COUNTER), 'reachGoal', 'bh_widget_open');
    // Повторный клик по кнопке закрывает окно.
    find('.fab').click();
    expect(openWindowKind()).toBeNull();
  });

  it('окно закрывается крестиком и Esc, фокус возвращается на кнопку', async () => {
    stubServer();
    await loadPage();
    find('.fab').click();
    expect(shadow().activeElement).toBe(find('.msg'));
    find<HTMLButtonElement>('.close').click();
    expect(openWindowKind()).toBeNull();
    expect(shadow().activeElement).toBe(find('.fab'));

    find('.fab').click();
    pressEscape();
    expect(openWindowKind()).toBeNull();
  });

  it('подписи для чтения с экрана: кнопка, крестик, окно', async () => {
    stubServer();
    await loadPage();
    find('.fab').click();
    expect(find('.close').getAttribute('aria-label')).toBe('Закрыть');
    const dialog = find('[role="dialog"]');
    const titleId = dialog.getAttribute('aria-labelledby') ?? '';
    expect(shadow().getElementById(titleId)?.textContent).toBe('Напишите нам');
    expect(find('.fab').getAttribute('aria-label')).toBe('Закрыть выбор мессенджера');
  });

  it('нет Метрики или номера счётчика: цели молча пропускаются', async () => {
    stubServer();
    await loadPage();
    expect(() => find('.fab').click()).not.toThrow();

    leavePage();
    const ym = stubMetrika();
    stubServer({
      settings: { status: 200, body: { ...(settingsWith() as object), metrikaCounterId: null } },
    });
    await loadPage();
    find('.fab').click();
    expect(goalsSent(ym)).toEqual([]);
  });

  it('ym бросает исключение: виджет работает дальше', async () => {
    stubServer();
    vi.stubGlobal('ym', () => {
      throw new Error('сломанная Метрика');
    });
    await loadPage();
    expect(() => find('.fab').click()).not.toThrow();
    expect(openWindowKind()).toBe('chooser');
  });
});

describe('тексты настроек выводятся только как текст', () => {
  const attack = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';

  it('разметка в текстах не становится элементами и не выполняется', async () => {
    stubServer({
      settings: {
        status: 200,
        body: settingsWith((s) => {
          s.button.content = 'text';
          s.button.text = attack.slice(0, 30);
          s.chooser.title = attack;
          s.chooser.text = attack;
          s.timerPopup = {
            ...s.timerPopup,
            enabled: true,
            minutes: 1,
            title: attack,
            text: attack,
          };
          s.exitPopup = { ...s.exitPopup, enabled: true, title: attack, text: attack };
        }),
      },
    });
    await loadPage();
    find('.fab').click();
    expect(find('.title').textContent).toBe(attack);
    expect(find('.text').textContent).toBe(attack);
    expect(shadow().querySelector('img, script')).toBeNull();
    pressEscape();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(openWindowKind()).toBe('timer');
    expect(shadow().querySelector('img, script')).toBeNull();
    expect(Reflect.get(window, '__xss')).toBeUndefined();
  });
});

describe('окно по таймеру', () => {
  const timerOn = (minutes: number) => ({
    status: 200,
    body: settingsWith((s) => (s.timerPopup = { ...s.timerPopup, enabled: true, minutes })),
  });

  it('через N минут от начала визита: событие timer_show и цель', async () => {
    const calls = stubServer({ settings: timerOn(2) });
    const ym = stubMetrika();
    await loadPage();
    await vi.advanceTimersByTimeAsync(2 * MINUTE - 1000);
    expect(openWindowKind()).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(openWindowKind()).toBe('timer');
    expect(find('.title').textContent).toBe('Остались вопросы?');
    expect(eventsSent(calls)).toEqual([{ type: 'timer_show' }]);
    expect(goalsSent(ym)).toEqual(['bh_popup_timer_show']);
  });

  it('переход на другую страницу не сбрасывает время визита', async () => {
    stubServer({ settings: timerOn(2) });
    await loadPage();
    await vi.advanceTimersByTimeAsync(MINUTE);
    leavePage();
    await loadPage();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(openWindowKind()).toBe('timer');
  });

  it('один раз на посетителя: метка в localStorage и cookie сайта', async () => {
    stubServer({ settings: timerOn(1) });
    await loadPage();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(openWindowKind()).toBe('timer');
    expect(document.cookie).toContain('bh_widget_timer_shown=1');
    leavePage();

    // Новый визит через час: окно уже было, больше не показывается.
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    await loadPage();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(openWindowKind()).toBeNull();
    leavePage();

    // localStorage очищен, cookie осталась: окна всё равно нет.
    localStorage.clear();
    await loadPage();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(openWindowKind()).toBeNull();
  });

  it('не показывается, если посетитель уже нажал мессенджер', async () => {
    stubServer({ settings: timerOn(1) });
    stubMetrika();
    vi.stubGlobal('open', () => null);
    await loadPage();
    vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    find('.fab').click();
    find('.msg').click();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(openWindowKind()).toBeNull();
  });

  it('не показывается поверх окна выбора', async () => {
    stubServer({ settings: timerOn(1) });
    await loadPage();
    find('.fab').click();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(openWindowKind()).toBe('chooser');
  });

  it('не показано из-за другого окна: показывается через 10 секунд после его закрытия', async () => {
    const calls = stubServer({ settings: timerOn(1) });
    await loadPage();
    find('.fab').click();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    pressEscape();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(openWindowKind()).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(openWindowKind()).toBe('timer');
    expect(eventsSent(calls)).toEqual([{ type: 'open' }, { type: 'timer_show' }]);
  });

  it('окно закрыто кликом по мессенджеру: окно по таймеру не показывается и потом', async () => {
    stubServer({ settings: timerOn(1) });
    vi.stubGlobal('open', () => null);
    await loadPage();
    vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    find('.fab').click();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    find('.msg').click();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(openWindowKind()).toBeNull();
  });

  it('выключено в настройках: не показывается', async () => {
    stubServer();
    await loadPage();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(openWindowKind()).toBeNull();
  });
});

describe('окно при уходе', () => {
  const exitOn = (change: (s: WidgetSettings) => void = () => {}) => ({
    status: 200,
    body: settingsWith((s) => {
      s.exitPopup = { ...s.exitPopup, enabled: true };
      change(s);
    }),
  });

  it('компьютер: курсор за верх окна, один раз за визит; событие exit_show и цель', async () => {
    const calls = stubServer({ settings: exitOn() });
    const ym = stubMetrika();
    await loadPage();
    mouseLeavesTop();
    expect(openWindowKind()).toBe('exit');
    expect(find('[role="dialog"]').getAttribute('aria-modal')).toBe('true');
    expect(find('.title').textContent).toBe('Уже уходите?');
    expect(eventsSent(calls)).toEqual([{ type: 'exit_show' }]);
    expect(goalsSent(ym)).toEqual(['bh_popup_exit_show']);
    pressEscape();
    mouseLeavesTop();
    expect(openWindowKind()).toBeNull();

    // Другая страница того же визита: окно уже было.
    leavePage();
    await loadPage();
    mouseLeavesTop();
    expect(openWindowKind()).toBeNull();
  });

  it('новый визит после 30 минут без действий: окно снова можно показать', async () => {
    stubServer({ settings: exitOn() });
    await loadPage();
    mouseLeavesTop();
    pressEscape();
    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    mouseLeavesTop();
    expect(openWindowKind()).toBe('exit');
  });

  it('не поверх другого окна виджета и не после клика по мессенджеру', async () => {
    stubServer({ settings: exitOn() });
    stubMetrika();
    vi.stubGlobal('open', () => null);
    await loadPage();
    vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    find('.fab').click();
    mouseLeavesTop();
    expect(openWindowKind()).toBe('chooser');
    find('.msg').click();
    mouseLeavesTop();
    expect(openWindowKind()).toBeNull();
  });

  it('курсор ушёл не вверх: окна нет', async () => {
    stubServer({ settings: exitOn() });
    await loadPage();
    document.dispatchEvent(new MouseEvent('mouseout', { clientY: 400, relatedTarget: null }));
    expect(openWindowKind()).toBeNull();
  });

  async function scrollTo(y: number, afterMs: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(afterMs);
    Object.defineProperty(window, 'scrollY', { value: y, configurable: true });
    window.dispatchEvent(new Event('scroll'));
  }

  it('телефон: быстрая прокрутка вверх показывает окно', async () => {
    stubPhone(true);
    stubServer({ settings: exitOn() });
    await loadPage();
    await scrollTo(3000, 1000);
    await scrollTo(2900, 10);
    await scrollTo(2600, 100);
    expect(openWindowKind()).toBeNull();
    await scrollTo(2200, 100);
    expect(openWindowKind()).toBe('exit');
    // На телефоне курсора нет: уход курсора за верх окно не показывает.
  });

  it('телефон: способ выключен настройкой, окна нет', async () => {
    stubPhone(true);
    stubServer({ settings: exitOn((s) => (s.exitPopup.mobileFastScrollUp = false)) });
    await loadPage();
    await scrollTo(3000, 1000);
    await scrollTo(2900, 10);
    await scrollTo(2000, 100);
    expect(openWindowKind()).toBeNull();
  });
});

describe('переход в мессенджер', () => {
  type FakeTab = { opener: unknown; closed: boolean; location: { href: string } };

  function stubNewTab(): FakeTab {
    const tab: FakeTab = { opener: window, closed: false, location: { href: 'about:blank' } };
    vi.stubGlobal(
      'open',
      vi.fn(() => tab),
    );
    return tab;
  }

  async function clickTelegram(): Promise<void> {
    find('.fab').click();
    find('.msg').click();
    await vi.advanceTimersByTimeAsync(5000);
  }

  it('компьютер: визит с данными, новая вкладка открыта сразу, потом ссылка с кодом', async () => {
    window.history.replaceState(null, '', '/?utm_source=yandex&utm_medium=cpc&yclid=777');
    const calls = stubServer();
    const ym = stubMetrika();
    const tab = stubNewTab();
    await loadPage();
    window.history.replaceState(null, '', '/catalog/item');
    await clickTelegram();

    expect(window.open).toHaveBeenCalledWith('', '_blank');
    // Вкладка бота не получает ссылку на страницу сайта.
    expect(tab.opener).toBeNull();
    expect(tab.location.href).toBe(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
    const visit = calls.find((call) => call.url.endsWith('/visits'));
    expect(visit?.method).toBe('POST');
    expect(visit?.init.credentials).toBe('omit');
    expect(visit?.init.headers).toBeUndefined();
    expect(visit?.body).toEqual({
      platform: 'telegram',
      clientId: '1712345678901234567',
      utmSource: 'yandex',
      utmMedium: 'cpc',
      utmCampaign: null,
      utmContent: null,
      utmTerm: null,
      yclid: '777',
      referrer: null,
      landingUrl: 'https://site.test/?utm_source=yandex&utm_medium=cpc&yclid=777',
      pageUrl: 'https://site.test/catalog/item',
    });
    expect(goalsSent(ym)).toEqual(['bh_widget_open', 'bh_click_telegram']);
    expect(openWindowKind()).toBeNull();
  });

  // TASK-023 Л-1: часть адреса после # браузер на серверы не шлёт, в ней бывают токены входа.
  it('адреса без #фрагмента: ни в localStorage, ни в запросе визита', async () => {
    window.history.replaceState(null, '', '/?utm_source=ya#access_token=AAA&refresh_token=BBB');
    const calls = stubServer();
    stubMetrika();
    stubNewTab();
    await loadPage();
    window.history.replaceState(null, '', '/catalog#access_token=CCC');
    await clickTelegram();

    const visit = calls.find((call) => call.url.endsWith('/visits'));
    expect(visit?.body).toMatchObject({
      landingUrl: 'https://site.test/?utm_source=ya',
      pageUrl: 'https://site.test/catalog',
    });
    const stored = Object.keys(localStorage).map((key) => localStorage.getItem(key) ?? '');
    expect(stored.join('')).not.toContain('access_token');
  });

  it('сервер не ответил или ошибся: переход к боту без кода', async () => {
    for (const visits of ['network-error' as const, 'never' as const, { status: 500, body: {} }]) {
      stubServer({ visits });
      const tab = stubNewTab();
      await loadPage();
      await clickTelegram();
      expect(tab.location.href).toBe('https://t.me/shop_bot');
      leavePage();
      document.body.replaceChildren();
    }
  });

  it('Метрика не отдала ClientID быстро: визит отправляется без него', async () => {
    const calls = stubServer();
    stubMetrika(null);
    stubNewTab();
    await loadPage();
    await clickTelegram();
    const visit = calls.find((call) => call.url.endsWith('/visits'));
    expect(visit?.body).toMatchObject({ clientId: null });
  });

  it('телефон или заблокированное окно: переход в той же вкладке', async () => {
    stubPhone(true);
    stubServer();
    const open = vi.fn(() => null);
    vi.stubGlobal('open', open);
    await loadPage();
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    await clickTelegram();
    expect(open).not.toHaveBeenCalled();
    expect(assign).toHaveBeenCalledWith(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);

    leavePage();
    document.body.replaceChildren();
    stubPhone(false);
    await loadPage();
    await clickTelegram();
    expect(open).toHaveBeenCalled();
    expect(assign).toHaveBeenLastCalledWith(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
  });

  it('ответ визита неверной формы: переход без кода', async () => {
    stubServer({ visits: { status: 201, body: { code: '<script>' } } });
    const tab = stubNewTab();
    await loadPage();
    await clickTelegram();
    expect(tab.location.href).toBe('https://t.me/shop_bot');
  });
});
