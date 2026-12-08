import type { CreateVisitRequest, widgetEventTypes } from '@saas/shared';
import { parseWidgetConfig, type WidgetConfig } from './settings.ts';
import { parseVisitCode } from './validate.ts';

// Запросы к публичным адресам виджета /api/widget/:siteKey/... (TASK-022).
// Все запросы «простые» по правилам CORS: без своих заголовков, тело строкой JSON
// (браузер ставит тип text/plain), поэтому предзапроса OPTIONS нет.
// credentials: 'omit': cookie сайта и сервера не отправляются и не принимаются.

export type WidgetEventType = (typeof widgetEventTypes)[number];

export class WidgetApi {
  private readonly base: string;

  constructor(apiOrigin: string, siteKey: string) {
    this.base = `${apiOrigin}/api/widget/${siteKey}`;
  }

  // Настройки виджета или null: сервер ответил ошибкой, сеть недоступна, ответ неверный.
  async loadConfig(): Promise<WidgetConfig | null> {
    try {
      const response = await this.request('/settings', { method: 'GET' });
      if (!response.ok) {
        return null;
      }
      const json: unknown = await response.json();
      return parseWidgetConfig(json);
    } catch {
      return null;
    }
  }

  // Сигнал загрузки для статуса «установлен» в кабинете (ТЗ 6.2). Ответ не нужен.
  sendLoad(): void {
    this.request('/load', { method: 'POST' }).catch(() => {});
  }

  sendEvent(type: WidgetEventType): void {
    this.send('/events', { type }).catch(() => {});
  }

  // Код визита или null, если сервер не ответил за timeoutMs или ответил не так.
  async createVisit(visit: CreateVisitRequest, timeoutMs: number): Promise<string | null> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const response = await this.send('/visits', visit, abort.signal);
      if (!response.ok) {
        return null;
      }
      const json: unknown = await response.json();
      return parseVisitCode(json);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private send(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    const init: RequestInit = { method: 'POST', body: JSON.stringify(body) };
    if (signal !== undefined) {
      init.signal = signal;
    }
    return this.request(path, init);
  }

  private request(path: string, init: RequestInit): Promise<Response> {
    return fetch(`${this.base}${path}`, { ...init, mode: 'cors', credentials: 'omit' });
  }
}
