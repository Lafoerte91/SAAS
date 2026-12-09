import type { MailLimits } from '../../config.ts';
import { RateLimiter } from './rate-limiter.ts';

// Общий предел отправленных писем на весь сервер, за час и за сутки (С-1, TASK-030).
// Почему: каждое письмо через сервис писем платное (тариф на число писем в месяц), а запрос
// регистрации анонимный. Без общего предела регистрации на случайные почты с многих адресов
// выбрали бы месячный тариф за сутки и дали бы отказы доставки, за которые сервис писем
// блокирует отправителя.
//
// Считаются только письма, которые действительно уходят (не запросы): сброс пароля
// на неизвестную почту предел не тратит. Счётчики в памяти процесса, как остальные пределы
// (rate-limiter.ts): при перезапуске сервера обнуляются.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WHOLE_SERVER = 'server';

type WindowName = 'hourly' | 'daily';

type Window = {
  name: WindowName;
  limit: number;
  limiter: RateLimiter;
  // Начало окна, в котором учтено последнее письмо, и окна последнего предупреждения:
  // по ним предупреждение пишется один раз за окно.
  lastStart?: number | undefined;
  warnedStart?: number | undefined;
};

// Отказ: какой предел исчерпан. warn: true — первый отказ в этом окне, его стоит записать
// в журнал; остальные отказы того же окна молчат, чтобы атака не заполнила журнал.
export type BudgetDecision =
  { allowed: true } | { allowed: false; window: WindowName; limit: number; warn: boolean };

export class ServerLetterBudget {
  readonly #windows: Window[];

  constructor(limits: MailLimits, now: () => number = Date.now) {
    this.#windows = [
      { name: 'hourly', limit: limits.hourly, limiter: newLimiter(limits.hourly, HOUR, now) },
      { name: 'daily', limit: limits.daily, limiter: newLimiter(limits.daily, DAY, now) },
    ];
  }

  // Можно ли отправить ещё одно письмо. Да: письмо сразу учтено во всех окнах.
  // Проверка и учёт идут без await между ними: одновременные запросы их не делят.
  take(): BudgetDecision {
    const full = this.#windows.find((window) => window.limiter.isLimited(WHOLE_SERVER));
    if (full !== undefined) {
      const warn = full.warnedStart !== full.lastStart;
      full.warnedStart = full.lastStart;
      return { allowed: false, window: full.name, limit: full.limit, warn };
    }
    for (const window of this.#windows) {
      window.lastStart = window.limiter.record(WHOLE_SERVER);
    }
    return { allowed: true };
  }
}

function newLimiter(limit: number, windowMs: number, now: () => number): RateLimiter {
  return new RateLimiter({ limit, windowMs }, now);
}
