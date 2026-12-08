import { describe, expect, it } from 'vitest';
import {
  canShowExitPopup,
  canShowTimerPopup,
  isMouseExit,
  ScrollUpDetector,
  timerDelayMs,
} from '../src/rules.ts';
import { continueVisit, isVisitOver, VISIT_IDLE_MS, type Visit } from '../src/visit.ts';

// Правила показа окон (ТЗ 7.2, 7.3) и границы визита (30 минут без действий).

const MINUTE = 60_000;
const page = { url: 'https://site.test/?utm_source=ya', referrer: 'https://ya.ru/' };

function visitAt(startedAt: number, lastActivityAt = startedAt): Visit {
  return {
    startedAt,
    lastActivityAt,
    landingUrl: 'https://site.test/first',
    referrer: '',
    exitShown: false,
  };
}

describe('границы визита', () => {
  it('первая загрузка начинает визит: начало, первая страница и referrer', () => {
    const { visit, isNew } = continueVisit(null, 1000, page);
    expect(isNew).toBe(true);
    expect(visit).toEqual({
      startedAt: 1000,
      lastActivityAt: 1000,
      landingUrl: page.url,
      referrer: page.referrer,
      exitShown: false,
    });
  });

  it('действие меньше чем через 30 минут продлевает визит, начало и первая страница те же', () => {
    const stored = visitAt(0, 10 * MINUTE);
    const { visit, isNew } = continueVisit(stored, 10 * MINUTE + VISIT_IDLE_MS - 1, page);
    expect(isNew).toBe(false);
    expect(visit.startedAt).toBe(0);
    expect(visit.landingUrl).toBe('https://site.test/first');
    expect(visit.lastActivityAt).toBe(10 * MINUTE + VISIT_IDLE_MS - 1);
  });

  it('30 минут без действий: новый визит, метка окна при уходе сбрасывается', () => {
    const stored = { ...visitAt(0, 5 * MINUTE), exitShown: true };
    const { visit, isNew } = continueVisit(stored, 5 * MINUTE + VISIT_IDLE_MS, page);
    expect(isNew).toBe(true);
    expect(visit.startedAt).toBe(5 * MINUTE + VISIT_IDLE_MS);
    expect(visit.exitShown).toBe(false);
    expect(visit.landingUrl).toBe(page.url);
  });

  it('визит из будущего (часы перевели назад) считается законченным', () => {
    expect(isVisitOver(visitAt(10 * MINUTE), 5 * MINUTE)).toBe(true);
  });

  it('30 минут без действий: визит окончен', () => {
    expect(isVisitOver(visitAt(0), VISIT_IDLE_MS - 1)).toBe(false);
    expect(isVisitOver(visitAt(0), VISIT_IDLE_MS)).toBe(true);
  });
});

describe('окно по таймеру', () => {
  it('время считается от начала визита, а не от загрузки страницы', () => {
    expect(timerDelayMs(0, 3, 1 * MINUTE)).toBe(2 * MINUTE);
    expect(timerDelayMs(0, 3, 3 * MINUTE)).toBe(0);
    expect(timerDelayMs(0, 3, 10 * MINUTE)).toBe(0);
  });

  const allowed = { enabled: true, shownBefore: false, clicked: false, windowOpen: false };

  it('показывается, если включено, не показано раньше, не было клика и нет другого окна', () => {
    expect(canShowTimerPopup(allowed)).toBe(true);
  });

  it('один раз на посетителя, не после клика по мессенджеру, не поверх окна, не выключенное', () => {
    expect(canShowTimerPopup({ ...allowed, shownBefore: true })).toBe(false);
    expect(canShowTimerPopup({ ...allowed, clicked: true })).toBe(false);
    expect(canShowTimerPopup({ ...allowed, windowOpen: true })).toBe(false);
    expect(canShowTimerPopup({ ...allowed, enabled: false })).toBe(false);
  });
});

describe('окно при уходе', () => {
  const allowed = { enabled: true, shownThisVisit: false, clicked: false, windowOpen: false };

  it('показывается один раз за визит, не поверх окна, не после клика', () => {
    expect(canShowExitPopup(allowed)).toBe(true);
    expect(canShowExitPopup({ ...allowed, shownThisVisit: true })).toBe(false);
    expect(canShowExitPopup({ ...allowed, windowOpen: true })).toBe(false);
    expect(canShowExitPopup({ ...allowed, clicked: true })).toBe(false);
    expect(canShowExitPopup({ ...allowed, enabled: false })).toBe(false);
  });

  it('компьютер: курсор ушёл из документа через верхний край', () => {
    expect(isMouseExit({ relatedTarget: null, clientY: 0 })).toBe(true);
    expect(isMouseExit({ relatedTarget: null, clientY: -5 })).toBe(true);
    // Ушёл вниз или вбок, или перешёл на другой элемент страницы.
    expect(isMouseExit({ relatedTarget: null, clientY: 300 })).toBe(false);
    expect(isMouseExit({ relatedTarget: {}, clientY: 0 })).toBe(false);
  });

  it('телефон: быстрая прокрутка вверх на 600 px со скоростью от 2000 px/с', () => {
    const detector = new ScrollUpDetector();
    expect(detector.onScroll(3000, 0)).toBe(false);
    // Первое движение вверх только начинает отрезок.
    expect(detector.onScroll(2900, 10)).toBe(false);
    expect(detector.onScroll(2600, 110)).toBe(false);
    // 2900 → 2300: 600 px за 0,2 с = 3000 px/с.
    expect(detector.onScroll(2300, 210)).toBe(true);
  });

  it('медленная прокрутка вверх и прокрутка вниз не срабатывают', () => {
    const slow = new ScrollUpDetector();
    slow.onScroll(3000, 0);
    slow.onScroll(2900, 100);
    // 2900 → 2200: 700 px за 1 с = 700 px/с.
    expect(slow.onScroll(2200, 1100)).toBe(false);

    const down = new ScrollUpDetector();
    down.onScroll(0, 0);
    expect(down.onScroll(1000, 50)).toBe(false);
    expect(down.onScroll(3000, 100)).toBe(false);
  });

  it('движение вниз обрывает отрезок прокрутки вверх', () => {
    const detector = new ScrollUpDetector();
    detector.onScroll(3000, 0);
    detector.onScroll(2900, 10);
    detector.onScroll(2600, 50);
    detector.onScroll(2700, 60);
    detector.onScroll(2650, 70);
    // Новый отрезок от 2650: 2650 → 2300 всего 350 px.
    expect(detector.onScroll(2300, 120)).toBe(false);
  });

  it('мгновенный прыжок одним событием (якорь) не срабатывает', () => {
    const detector = new ScrollUpDetector();
    detector.onScroll(5000, 0);
    expect(detector.onScroll(0, 5)).toBe(false);
  });
});
