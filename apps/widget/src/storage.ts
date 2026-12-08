import { continueVisit, isVisitOver, newVisit, parseStoredVisit, type Visit } from './visit.ts';

// Что виджет помнит о посетителе в браузере (ТЗ 7.2, 7.3): визит, показ окна по таймеру,
// клик по мессенджеру. Хранилище сайта: localStorage, для окна по таймеру ещё и cookie.
// Браузер может запретить доступ к хранилищу (настройки, встроенный фрейм): тогда
// значения живут в памяти до ухода со страницы, ошибки не бросаются.

const VISIT_KEY = 'bh_widget_visit';
const TIMER_SHOWN_KEY = 'bh_widget_timer_shown';
const CLICKED_KEY = 'bh_widget_clicked';
// Год: окно по таймеру показывается посетителю один раз (ТЗ 7.2).
const TIMER_COOKIE_MAX_AGE_S = 365 * 24 * 60 * 60;
// Продление визита пишется не чаще раза в 5 секунд: прокрутка даёт десятки событий
// в секунду, а запись в localStorage идёт в основном потоке страницы.
const TOUCH_WRITE_INTERVAL_MS = 5000;

function readItem(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeItem(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Хранилище недоступно: значение останется только в памяти.
  }
}

function hasCookie(name: string): boolean {
  try {
    return document.cookie.split(';').some((part) => part.trim() === `${name}=1`);
  } catch {
    return false;
  }
}

function writeCookie(name: string): void {
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  try {
    document.cookie = `${name}=1; path=/; max-age=${TIMER_COOKIE_MAX_AGE_S}; SameSite=Lax${secure}`;
  } catch {
    // cookie запрещены: останется метка в localStorage.
  }
}

export class VisitorStore {
  private memoryVisit: Visit | null = null;
  private timerShown = false;
  private clicked = false;
  private lastTouchAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly currentPage: () => { url: string; referrer: string }) {}

  // Действие посетителя (загрузка страницы, касание, клавиша, прокрутка).
  // true: начался новый визит.
  touch(now: number): boolean {
    if (now - this.lastTouchAt < TOUCH_WRITE_INTERVAL_MS && now >= this.lastTouchAt) {
      return false;
    }
    this.lastTouchAt = now;
    const { visit, isNew } = continueVisit(this.readVisit(), now, this.currentPage());
    this.saveVisit(visit);
    return isNew;
  }

  // Текущий визит без продления. Визита нет: начинается новый.
  visit(now: number): Visit {
    const stored = this.readVisit();
    if (stored !== null) {
      return stored;
    }
    const visit = newVisit(now, this.currentPage());
    this.saveVisit(visit);
    return visit;
  }

  isVisitOver(now: number): boolean {
    const stored = this.readVisit();
    return stored === null || isVisitOver(stored, now);
  }

  markExitShown(now: number): void {
    this.saveVisit({ ...this.visit(now), exitShown: true });
  }

  // Окно по таймеру уже показывалось: метка в localStorage или в cookie.
  wasTimerShown(): boolean {
    return this.timerShown || readItem(TIMER_SHOWN_KEY) === '1' || hasCookie(TIMER_SHOWN_KEY);
  }

  markTimerShown(): void {
    this.timerShown = true;
    writeItem(TIMER_SHOWN_KEY, '1');
    writeCookie(TIMER_SHOWN_KEY);
  }

  hasClickedMessenger(): boolean {
    return this.clicked || readItem(CLICKED_KEY) === '1';
  }

  markMessengerClicked(): void {
    this.clicked = true;
    writeItem(CLICKED_KEY, '1');
  }

  private readVisit(): Visit | null {
    return parseStoredVisit(readItem(VISIT_KEY)) ?? this.memoryVisit;
  }

  private saveVisit(visit: Visit): void {
    this.memoryVisit = visit;
    writeItem(VISIT_KEY, JSON.stringify(visit));
  }
}
