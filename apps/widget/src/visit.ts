import { anyString, boolean, finiteNumber, object, parseWith } from './validate.ts';

// Визит посетителя для правил окон (ТЗ 7.2): начинается с первой загрузки страницы
// и заканчивается после 30 минут без действий, как в Метрике.
// Хранится в localStorage сайта, поэтому переход между страницами визит не сбрасывает.

export const VISIT_IDLE_MS = 30 * 60_000;

// Что сохраняется о визите. Первая страница и referrer нужны для визита на сервере
// (ТЗ 7.5): метки UTM и yclid есть только в адресе первой страницы.
export type Visit = {
  startedAt: number;
  lastActivityAt: number;
  landingUrl: string;
  referrer: string;
  // Окно при уходе уже показано в этом визите (ТЗ 7.3: не чаще раза за визит).
  exitShown: boolean;
};

const visitCheck = object({
  startedAt: finiteNumber,
  lastActivityAt: finiteNumber,
  landingUrl: anyString,
  referrer: anyString,
  exitShown: boolean,
});

// Страница, на которой начинается визит.
export type PageInfo = { url: string; referrer: string };

// Визит из хранилища. localStorage сайта может поменять любой скрипт сайта,
// поэтому значение проверяется (validate.ts). Неверное значение: визита нет.
export function parseStoredVisit(raw: string | null): Visit | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parseWith(visitCheck, parsed);
  } catch {
    return null;
  }
}

// Визит закончен: 30 минут без действий. Время из будущего (часы перевели назад)
// тоже считается концом визита, иначе таймер окна мог бы ждать часами.
export function isVisitOver(visit: Visit, now: number): boolean {
  return now - visit.lastActivityAt >= VISIT_IDLE_MS || now < visit.startedAt;
}

export function newVisit(now: number, page: PageInfo): Visit {
  return {
    startedAt: now,
    lastActivityAt: now,
    landingUrl: page.url,
    referrer: page.referrer,
    exitShown: false,
  };
}

// Действие посетителя: продлить текущий визит или начать новый.
export function continueVisit(
  stored: Visit | null,
  now: number,
  page: PageInfo,
): { visit: Visit; isNew: boolean } {
  if (stored === null || isVisitOver(stored, now)) {
    return { visit: newVisit(now, page), isNew: true };
  }
  return { visit: { ...stored, lastActivityAt: now }, isNew: false };
}
