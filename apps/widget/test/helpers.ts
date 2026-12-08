import { vi } from 'vitest';
import { defaultWidgetSettings, type WidgetSettings } from '@saas/shared';

// Общие заглушки модульных тестов виджета: сервер (fetch), Метрика (ym), телефон.

export const API = 'https://api.test';
export const SITE_KEY = 'Ab3'.repeat(8);
export const VISIT_CODE = 'Code0123456789ab';
export const COUNTER = '12345678';

export type Reply = { status: number; body?: unknown } | 'network-error' | 'never';

export type ServerReplies = { settings?: Reply; visits?: Reply };

export type Call = { url: string; method: string; body: unknown; init: RequestInit };

export function settingsWith(change: (settings: WidgetSettings) => void = () => {}): unknown {
  const settings = structuredClone(defaultWidgetSettings);
  change(settings);
  return {
    settings,
    metrikaCounterId: COUNTER,
    messengers: [{ platform: 'telegram', username: 'shop_bot' }],
  };
}

// Заглушка fetch: отвечает на адреса виджета и записывает все запросы.
export function stubServer(replies: ServerReplies = {}): Call[] {
  const calls: Call[] = [];
  const settings = replies.settings ?? { status: 200, body: settingsWith() };
  const visits = replies.visits ?? { status: 201, body: { code: VISIT_CODE } };
  vi.stubGlobal('fetch', (input: string, init: RequestInit = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ url: input, method: init.method ?? 'GET', body, init });
    if (input.endsWith('/settings')) {
      return respond(settings, init);
    }
    if (input.endsWith('/visits')) {
      return respond(visits, init);
    }
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  return calls;
}

function respond(reply: Reply, init: RequestInit): Promise<Response> {
  if (reply === 'network-error') {
    return Promise.reject(new TypeError('Failed to fetch'));
  }
  if (reply === 'never') {
    // Сервер молчит: запрос заканчивается только отменой по таймеру скрипта.
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
  }
  return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status }));
}

// Метрика на странице: ym с ответом на getClientID. clientId null: Метрика не отвечает.
export function stubMetrika(clientId: string | null = '1712345678901234567') {
  const ym = vi.fn((...args: unknown[]) => {
    const callback = args[2];
    if (args[1] === 'getClientID' && clientId !== null && typeof callback === 'function') {
      callback(clientId);
    }
  });
  vi.stubGlobal('ym', ym);
  return ym;
}

// Телефон или компьютер: скрипт определяет по медиазапросу (hover: none) and (pointer: coarse).
export function stubPhone(phone: boolean): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: phone && query === '(hover: none) and (pointer: coarse)',
    media: query,
  }));
}

export function shadow(): ShadowRoot {
  const root = document.querySelector('[data-bh-widget]')?.shadowRoot;
  if (!root) {
    throw new Error('виджет не показан');
  }
  return root;
}

export function find<T extends Element = HTMLElement>(selector: string): T {
  const element = shadow().querySelector<T>(selector);
  if (!element) {
    throw new Error(`нет элемента ${selector}`);
  }
  return element;
}

export function openWindowKind(): string | null {
  return (
    document
      .querySelector('[data-bh-widget]')
      ?.shadowRoot?.querySelector('[role="dialog"]')
      ?.getAttribute('data-kind') ?? null
  );
}

export function eventsSent(calls: Call[]): unknown[] {
  return calls.filter((call) => call.url.endsWith('/events')).map((call) => call.body);
}

export function goalsSent(ym: ReturnType<typeof stubMetrika>): unknown[] {
  return ym.mock.calls.filter((args) => args[1] === 'reachGoal').map((args) => args[2]);
}

export function mouseLeavesTop(): void {
  document.dispatchEvent(new MouseEvent('mouseout', { clientY: 0, relatedTarget: null }));
}

export function pressEscape(): void {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
}
