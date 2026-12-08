// Правила показа всплывающих окон (ТЗ 7.2, 7.3). Чистые функции: их проверяют
// модульные тесты, а widget.ts только собирает для них факты.

// Окно по таймеру: включено, этому посетителю ещё не показывалось, мессенджер
// не нажимали, другого окна виджета на экране нет.
export function canShowTimerPopup(state: {
  enabled: boolean;
  shownBefore: boolean;
  clicked: boolean;
  windowOpen: boolean;
}): boolean {
  return state.enabled && !state.shownBefore && !state.clicked && !state.windowOpen;
}

// Окно при уходе: включено, в этом визите не показывалось, мессенджер не нажимали,
// другого окна виджета на экране нет.
export function canShowExitPopup(state: {
  enabled: boolean;
  shownThisVisit: boolean;
  clicked: boolean;
  windowOpen: boolean;
}): boolean {
  return state.enabled && !state.shownThisVisit && !state.clicked && !state.windowOpen;
}

// Сколько ждать окна по таймеру: N минут считаются от начала визита, а не от загрузки
// страницы (ТЗ 7.2). Время уже прошло: 0, показать сразу.
export function timerDelayMs(visitStartedAt: number, minutes: number, now: number): number {
  return Math.max(0, visitStartedAt + minutes * 60_000 - now);
}

// Компьютер: курсор ушёл из документа (relatedTarget === null) через верхний край
// (clientY <= 0), то есть к вкладкам и адресной строке. Способ 5 docs/research/exit-intent-mobile.md.
export function isMouseExit(event: { relatedTarget: unknown; clientY: number }): boolean {
  return event.relatedTarget === null && event.clientY <= 0;
}

// Пороги быстрой прокрутки вверх на телефоне: значения прототипа spikes/exit-intent
// (TASK-005). Подбираются по итогам проверки на устройствах (вопрос В-10).
const SCROLL_UP_MIN_DISTANCE_PX = 600;
const SCROLL_UP_MIN_SPEED_PX_PER_S = 2000;

// Телефон: быстрая прокрутка вверх (способ 2 docs/research/exit-intent-mobile.md).
// Скорость средняя по отрезку движения вверх: всё расстояние от первого события движения
// вверх, делённое на всё время. Сдвиг первого события в расстояние не входит (время прошлого
// события может быть давним), поэтому мгновенный прыжок одним событием (якорь) не срабатывает.
export class ScrollUpDetector {
  private lastY: number | null = null;
  private upStart: { y: number; time: number } | null = null;

  // Новое положение прокрутки. true: это быстрая прокрутка вверх.
  onScroll(y: number, now: number): boolean {
    const movingUp = this.lastY !== null && y < this.lastY;
    this.lastY = y;
    if (!movingUp) {
      this.upStart = null;
      return false;
    }
    if (this.upStart === null) {
      this.upStart = { y, time: now };
      return false;
    }
    const distance = this.upStart.y - y;
    const seconds = (now - this.upStart.time) / 1000;
    if (distance < SCROLL_UP_MIN_DISTANCE_PX || seconds <= 0) {
      return false;
    }
    if (distance / seconds < SCROLL_UP_MIN_SPEED_PX_PER_S) {
      return false;
    }
    this.upStart = null;
    return true;
  }
}
