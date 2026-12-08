import type { CreateVisitRequest } from '@saas/shared';
import { parseUrl, withoutFragment } from './url.ts';
import { widgetApiLimits } from './validate.ts';

// Данные визита для сервера при клике по мессенджеру (ТЗ 7.5). Значения обрезаются
// до пределов сервера (widgetApiLimits): иначе сервер отклонил бы весь визит,
// и чат остался бы без источника.

type Platform = CreateVisitRequest['platform'];

export type VisitFacts = {
  platform: Platform;
  // ClientID Метрики или null, если Метрики нет или она не ответила.
  clientId: string | null;
  // Первая страница визита и referrer на ней (из визита в localStorage).
  landingUrl: string;
  referrer: string;
  // Текущая страница, на которой нажат мессенджер.
  pageUrl: string;
};

const CLIENT_ID = new RegExp(`^[0-9]{1,${widgetApiLimits.clientId}}$`);

export function buildVisitRequest(facts: VisitFacts): CreateVisitRequest {
  // Метки UTM и yclid есть только в адресе первой страницы визита.
  const tags = searchParams(facts.landingUrl);
  const tag = (name: string, max: number) => textOrNull(tags.get(name), max);
  return {
    platform: facts.platform,
    clientId: facts.clientId !== null && CLIENT_ID.test(facts.clientId) ? facts.clientId : null,
    utmSource: tag('utm_source', widgetApiLimits.utm),
    utmMedium: tag('utm_medium', widgetApiLimits.utm),
    utmCampaign: tag('utm_campaign', widgetApiLimits.utm),
    utmContent: tag('utm_content', widgetApiLimits.utm),
    utmTerm: tag('utm_term', widgetApiLimits.utm),
    yclid: tag('yclid', widgetApiLimits.yclid),
    referrer: httpUrlOrNull(facts.referrer),
    landingUrl: httpUrlOrNull(facts.landingUrl),
    pageUrl: currentPageUrl(facts.pageUrl),
  };
}

function searchParams(url: string): URLSearchParams {
  return parseUrl(url)?.searchParams ?? new URLSearchParams();
}

function textOrNull(value: string | null | undefined, max: number): string | null {
  const text = (value ?? '').trim().slice(0, max).trim();
  return text === '' ? null : text;
}

// Адрес http(s) не длиннее предела или null. Адрес не обрезается: обрезанный адрес
// мог бы вести не туда. Другие схемы (android-app:, file:) сервер не принимает.
// Часть после # убирается и здесь: визит мог сохраниться в localStorage до TASK-024.
function httpUrlOrNull(value: string): string | null {
  const url = value.length > widgetApiLimits.url ? null : parseUrl(value);
  return url?.protocol === 'https:' || url?.protocol === 'http:' ? withoutFragment(value) : null;
}

// Текущая страница обязательна. Слишком длинный адрес: без параметров, затем только сайт.
function currentPageUrl(value: string): string {
  const full = httpUrlOrNull(value);
  const url = parseUrl(value);
  if (full !== null || url === null) {
    return full ?? value;
  }
  return httpUrlOrNull(`${url.origin}${url.pathname}`) ?? `${url.origin}/`;
}
