// Яндекс Метрика на странице сайта (ТЗ 7.4, 7.5). Только два метода JavaScript API,
// по официальной документации (конспект docs/research/yandex-metrika-js-api.md):
//   ym(XXXXXXXX, 'reachGoal', target)            цель «Целевое событие»;
//   ym(XXXXXXXX, 'getClientID', function (id) {}) ClientID посетителя, строка.
// Виджет только читает глобальную функцию ym сайта и ничего в window не записывает.
// Код счётчика объявляет ym сразу (очередь вызовов до загрузки tag.js), поэтому вызов
// до загрузки Метрики не теряется. Нет ym или номера счётчика: молча пропускаем.

export const metrikaGoals = {
  open: 'bh_widget_open',
  clickTelegram: 'bh_click_telegram',
  clickMax: 'bh_click_max',
  timerShow: 'bh_popup_timer_show',
  exitShow: 'bh_popup_exit_show',
} as const;

export type MetrikaGoal = (typeof metrikaGoals)[keyof typeof metrikaGoals];

function siteYm(): ((...args: unknown[]) => unknown) | undefined {
  const ym: unknown = Reflect.get(window, 'ym');
  if (typeof ym !== 'function') {
    return undefined;
  }
  return (...args: unknown[]): unknown => Reflect.apply(ym, window, args);
}

export function reachGoal(counterId: number | null, goal: MetrikaGoal): void {
  const ym = siteYm();
  if (ym === undefined || counterId === null) {
    return;
  }
  try {
    ym(counterId, 'reachGoal', goal);
  } catch {
    // Ошибка в коде Метрики не должна мешать виджету.
  }
}

// ClientID или null, если Метрики нет или она не ответила за timeoutMs.
export function readClientId(counterId: number | null, timeoutMs: number): Promise<string | null> {
  const ym = siteYm();
  if (ym === undefined || counterId === null) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    const finish = (value: string | null) => {
      clearTimeout(timer);
      resolve(value);
    };
    try {
      ym(counterId, 'getClientID', (clientId: unknown) => {
        finish(typeof clientId === 'string' ? clientId : null);
      });
    } catch {
      finish(null);
    }
  });
}
