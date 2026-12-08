import { WidgetApi } from './api.ts';
import { buildVisitRequest } from './attribution.ts';
import { metrikaGoals, reachGoal, readClientId, type MetrikaGoal } from './metrika.ts';
import { goToBot, openBlankTab, telegramBotUrl } from './navigation.ts';
import {
  canShowExitPopup,
  canShowTimerPopup,
  isMouseExit,
  ScrollUpDetector,
  timerDelayMs,
} from './rules.ts';
import type { ScriptConfig } from './script-tag.ts';
import type { Messenger, WidgetConfig } from './settings.ts';
import { VisitorStore } from './storage.ts';
import { withoutFragment } from './url.ts';
import { accentColors } from './ui/colors.ts';
import { WidgetView } from './ui/view.ts';

// Виджет на странице сайта: кнопка, окно выбора, окно по таймеру, окно при уходе,
// переход в мессенджер (ТЗ 7.1–7.5). Правила показа в rules.ts, хранилище в storage.ts,
// вид в ui/. Здесь только связь между ними и обработчики событий страницы.
//
// Обработчики страницы пассивные и ничего не отменяют (без preventDefault и
// stopPropagation): сайту они не мешают. Ошибка внутри обработчика гасится.

export type WidgetHandle = { stop: () => void } | null;

// Сколько ждать ClientID от Метрики при клике (ответ обычно мгновенный: запрос
// сделан ещё при загрузке страницы).
const CLIENT_ID_WAIT_MS = 1000;
// Сколько ждать код визита от сервера. Дольше: переход к боту без кода (ТЗ 7.5).
const VISIT_WAIT_MS = 3000;
// Окно по таймеру, не показанное из-за другого окна виджета, повторяется через столько
// после закрытия того окна: сразу после закрытия новое окно раздражало бы.
const TIMER_RETRY_AFTER_CLOSE_MS = 10_000;
// Цель Метрики клика по мессенджеру (ТЗ 7.4).
const clickGoals: Record<Messenger['platform'] | 'max', MetrikaGoal> = {
  telegram: metrikaGoals.clickTelegram,
  max: metrikaGoals.clickMax,
};
// Телефон или планшет: основной ввод пальцем, наведения курсора нет.
const PHONE_QUERY = '(hover: none) and (pointer: coarse)';

export async function startWidget(script: ScriptConfig): Promise<WidgetHandle> {
  const api = new WidgetApi(script.apiOrigin, script.siteKey);
  const store = new VisitorStore(currentPage);
  // Загрузка страницы тоже действие посетителя: начинает или продлевает визит.
  store.touch(Date.now());
  api.sendLoad();
  const config = await api.loadConfig();
  if (config === null || config.messengers.length === 0) {
    return null;
  }
  const phone = isPhone();
  const { button } = config.settings;
  const colors = accentColors(button.color);
  if (!(phone ? button.showOnMobile : button.showOnDesktop) || colors === null) {
    return null;
  }
  await documentReady();
  const widget = new Widget(api, store, config, phone, colors);
  widget.start();
  return widget;
}

class Widget {
  private readonly view: WidgetView;
  private readonly scrollUp = new ScrollUpDetector();
  private readonly clientId: Promise<string | null>;
  private readonly removers: (() => void)[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  // Окно по таймеру пора было показать, но мешало другое окно виджета.
  private timerWaitsForClose = false;

  constructor(
    private readonly api: WidgetApi,
    private readonly store: VisitorStore,
    private readonly config: WidgetConfig,
    private readonly phone: boolean,
    colors: { accent: string; ink: string },
  ) {
    this.view = new WidgetView(document, {
      settings: config.settings,
      messengers: config.messengers,
      phone,
      colors,
      onFabClick: () => this.safely(() => this.toggleChooser()),
      onMessengerClick: (messenger) => this.safely(() => this.goToMessenger(messenger)),
      onClose: () => this.safely(() => this.onWindowClosed()),
    });
    // ClientID запрашивается при загрузке страницы (ТЗ 7.5), к клику он уже готов.
    this.clientId = readClientId(config.counterId, CLIENT_ID_WAIT_MS);
  }

  start(): void {
    this.view.mount();
    this.listen(document, 'pointerdown', () => this.onActivity());
    this.listen(document, 'keydown', (event) => this.onKey(event));
    this.listen(window, 'scroll', () => this.onScroll());
    if (!this.phone) {
      this.listen(document, 'mouseout', (event) => this.onMouseOut(event));
    }
    this.scheduleTimer();
  }

  stop(): void {
    clearTimeout(this.timer);
    for (const remove of this.removers) {
      remove();
    }
    this.view.remove();
  }

  private onActivity(): void {
    if (this.store.touch(Date.now())) {
      // Начался новый визит: таймер окна считается от его начала.
      this.scheduleTimer();
    }
  }

  private onKey(event: Event): void {
    this.onActivity();
    if (event instanceof KeyboardEvent && event.key === 'Escape') {
      this.view.close();
    }
  }

  private onScroll(): void {
    this.onActivity();
    const { exitPopup } = this.config.settings;
    if (!this.phone || !exitPopup.enabled || !exitPopup.mobileFastScrollUp) {
      return;
    }
    if (this.scrollUp.onScroll(window.scrollY, Date.now())) {
      this.tryShowExit();
    }
  }

  private onMouseOut(event: Event): void {
    if (event instanceof MouseEvent && isMouseExit(event)) {
      this.onActivity();
      this.tryShowExit();
    }
  }

  private scheduleTimer(): void {
    clearTimeout(this.timer);
    const { timerPopup } = this.config.settings;
    if (!timerPopup.enabled || this.store.wasTimerShown() || this.store.hasClickedMessenger()) {
      return;
    }
    const now = Date.now();
    const delay = timerDelayMs(this.store.visit(now).startedAt, timerPopup.minutes, now);
    this.timer = setTimeout(() => this.safely(() => this.onTimer()), delay);
  }

  private onTimer(): void {
    const now = Date.now();
    const { timerPopup } = this.config.settings;
    // Визит закончился без действий: следующее действие начнёт новый визит и таймер.
    if (this.store.isVisitOver(now)) {
      return;
    }
    // Визит начат заново в другой вкладке сайта: ждать от нового начала.
    if (timerDelayMs(this.store.visit(now).startedAt, timerPopup.minutes, now) > 0) {
      this.scheduleTimer();
      return;
    }
    const allowed = canShowTimerPopup({
      enabled: timerPopup.enabled,
      shownBefore: this.store.wasTimerShown(),
      clicked: this.store.hasClickedMessenger(),
      windowOpen: this.view.openKind !== null,
    });
    if (!allowed && this.view.openKind !== null) {
      // Мешает другое окно: повторить после его закрытия (onWindowClosed).
      this.timerWaitsForClose = true;
      return;
    }
    if (allowed) {
      this.store.markTimerShown();
      this.view.open('timer');
      this.api.sendEvent('timer_show');
      reachGoal(this.config.counterId, metrikaGoals.timerShow);
    }
  }

  private onWindowClosed(): void {
    if (!this.timerWaitsForClose) {
      return;
    }
    this.timerWaitsForClose = false;
    clearTimeout(this.timer);
    // Повтор проходит те же проверки (onTimer): после клика по мессенджеру окна не будет.
    this.timer = setTimeout(() => this.safely(() => this.onTimer()), TIMER_RETRY_AFTER_CLOSE_MS);
  }

  private tryShowExit(): void {
    const now = Date.now();
    const allowed = canShowExitPopup({
      enabled: this.config.settings.exitPopup.enabled,
      shownThisVisit: this.store.visit(now).exitShown,
      clicked: this.store.hasClickedMessenger(),
      windowOpen: this.view.openKind !== null,
    });
    if (allowed) {
      this.store.markExitShown(now);
      this.view.open('exit');
      this.api.sendEvent('exit_show');
      reachGoal(this.config.counterId, metrikaGoals.exitShow);
    }
  }

  private toggleChooser(): void {
    if (this.view.openKind === 'chooser') {
      this.view.close();
      return;
    }
    this.view.open('chooser');
    this.api.sendEvent('open');
    reachGoal(this.config.counterId, metrikaGoals.open);
  }

  // Клик по мессенджеру. Вкладка открывается здесь же, синхронно: иначе браузер
  // её заблокирует (navigation.ts).
  private goToMessenger(messenger: Messenger): void {
    const tab = this.phone ? null : openBlankTab();
    this.store.markMessengerClicked();
    clearTimeout(this.timer);
    this.view.close();
    reachGoal(this.config.counterId, clickGoals[messenger.platform]);
    const go = (code: string | null) => goToBot(telegramBotUrl(messenger.username, code), tab);
    this.requestVisitCode(messenger).then(go, () => go(null));
  }

  private async requestVisitCode(messenger: Messenger): Promise<string | null> {
    // Метрики не было при загрузке (её код ниже на странице): спросить ещё раз.
    const clientId =
      (await this.clientId) ?? (await readClientId(this.config.counterId, CLIENT_ID_WAIT_MS));
    const visit = this.store.visit(Date.now());
    const request = buildVisitRequest({
      platform: messenger.platform,
      clientId,
      landingUrl: visit.landingUrl,
      referrer: visit.referrer,
      pageUrl: withoutFragment(window.location.href),
    });
    return this.api.createVisit(request, VISIT_WAIT_MS);
  }

  private listen(target: EventTarget, type: string, handler: (event: Event) => void): void {
    const listener = (event: Event) => this.safely(() => handler(event));
    target.addEventListener(type, listener, { passive: true });
    this.removers.push(() => target.removeEventListener(type, listener));
  }

  // Ошибка виджета не должна ломать сайт клиента: гасится молча.
  private safely(work: () => void): void {
    try {
      work();
    } catch {
      // Ничего: виджет на чужом сайте не пишет в консоль.
    }
  }
}

function currentPage(): { url: string; referrer: string } {
  return { url: withoutFragment(window.location.href), referrer: document.referrer };
}

function isPhone(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(PHONE_QUERY).matches;
}

// Скрипт может стоять в <head> (так советует Tilda): тогда body ещё нет.
function documentReady(): Promise<void> {
  if (document.body !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    document.addEventListener('DOMContentLoaded', () => resolve(), { once: true });
  });
}
