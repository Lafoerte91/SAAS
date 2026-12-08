import type { WidgetSettings } from '@saas/shared';
import type { Messenger } from '../settings.ts';
import { createIcon } from './icons.ts';
import { widgetCss } from './styles.ts';

// Кнопка и окна виджета (ТЗ 7.1–7.3) внутри Shadow DOM.
// Тексты настроек выводятся только через textContent: их задаёт клиент в кабинете,
// а показываются они на публичном сайте (ТЗ 11, security TASK-022).
// Shadow DOM открытый (mode: 'open'): закрытый не защищает от скриптов сайта
// (они выполняются на той же странице), но мешает тестам и вспомогательным программам.

export type WindowKind = 'chooser' | 'timer' | 'exit';

export type ViewOptions = {
  settings: WidgetSettings;
  messengers: Messenger[];
  phone: boolean;
  colors: { accent: string; ink: string };
  onFabClick: () => void;
  onMessengerClick: (messenger: Messenger) => void;
  // Окно закрыто (крестиком, Esc, затемнением, кнопкой или из кода).
  onClose: () => void;
};

type Placement = { className: string; scrim: 'none' | 'dark' | 'light' };

// Где показывается окно (макет «Строгий»). Компьютер: выбор и окно по таймеру в углу
// над кнопкой, окно при уходе по центру с затемнением. Телефон: выбор и окно при уходе
// листом снизу, окно по таймеру карточкой над кнопкой (не закрывает сайт целиком).
const placements: Record<'desktop' | 'phone', Record<WindowKind, Placement>> = {
  desktop: {
    chooser: { className: 'corner', scrim: 'none' },
    timer: { className: 'corner', scrim: 'none' },
    exit: { className: 'modal', scrim: 'dark' },
  },
  phone: {
    chooser: { className: 'sheet', scrim: 'light' },
    timer: { className: 'float', scrim: 'none' },
    exit: { className: 'sheet', scrim: 'dark' },
  },
};

const messengerNames: Record<Messenger['platform'], string> = { telegram: 'Telegram' };

export class WidgetView {
  private readonly host: HTMLElement;
  private readonly shadow: ShadowRoot;
  private readonly root: HTMLElement;
  private readonly fab: HTMLButtonElement;
  private opened: { kind: WindowKind; elements: HTMLElement[] } | null = null;

  constructor(
    private readonly document: Document,
    private readonly options: ViewOptions,
  ) {
    this.host = document.createElement('div');
    this.host.setAttribute('data-bh-widget', '');
    this.shadow = this.host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = widgetCss(options.settings.style);
    this.root = this.createRoot();
    this.fab = this.createFab();
    this.root.append(this.fab);
    this.shadow.append(style, this.root);
  }

  mount(): void {
    this.document.body.append(this.host);
  }

  remove(): void {
    this.host.remove();
  }

  get openKind(): WindowKind | null {
    return this.opened?.kind ?? null;
  }

  open(kind: WindowKind): void {
    this.close();
    const placement = placements[this.options.phone ? 'phone' : 'desktop'][kind];
    const window = this.createWindow(kind, placement);
    const elements = placement.scrim === 'none' ? [window] : [this.createScrim(placement), window];
    this.root.append(...elements);
    this.opened = { kind, elements };
    if (kind === 'chooser') {
      this.setFabOpen(true);
    }
    // Фокус в окно, только если его открыл посетитель или окно закрывает сайт.
    // Окно по таймеру появляется само и не мешает читать, фокус не забирает.
    if (kind === 'chooser' || placement.scrim !== 'none') {
      window.querySelector<HTMLElement>('.msg')?.focus();
    }
  }

  close(): void {
    if (this.opened === null) {
      return;
    }
    const focusInside = this.opened.elements.some((element) =>
      element.contains(this.shadow.activeElement),
    );
    for (const element of this.opened.elements) {
      element.remove();
    }
    this.opened = null;
    this.setFabOpen(false);
    this.options.onClose();
    // Фокус был в окне: вернуть его на кнопку, а не потерять в начале страницы.
    if (focusInside) {
      this.fab.focus();
    }
  }

  private createRoot(): HTMLElement {
    const { button } = this.options.settings;
    const root = this.element('div', `bh ${button.corner === 'bottom-left' ? 'left' : 'right'}`);
    // Числа отступов проверены схемой (целые 0-200), цвет проверен accentColors.
    root.style.setProperty('--bh-x', `${button.offsetX}px`);
    root.style.setProperty('--bh-y', `${button.offsetY}px`);
    root.style.setProperty('--bh-accent', this.options.colors.accent);
    root.style.setProperty('--bh-ink', this.options.colors.ink);
    return root;
  }

  private createFab(): HTMLButtonElement {
    const { button } = this.options.settings;
    const fab = this.element('button', button.content === 'text' ? 'fab with-text' : 'fab');
    fab.type = 'button';
    fab.setAttribute('aria-haspopup', 'dialog');
    fab.addEventListener('click', () => this.options.onFabClick());
    this.fillFab(fab, false);
    return fab;
  }

  private setFabOpen(open: boolean): void {
    this.fab.classList.toggle('open', open);
    this.fillFab(this.fab, open);
  }

  private fillFab(fab: HTMLButtonElement, open: boolean): void {
    const { button } = this.options.settings;
    fab.setAttribute('aria-expanded', String(open));
    fab.setAttribute('aria-label', open ? 'Закрыть выбор мессенджера' : button.text);
    const icon = createIcon(this.document, open ? 'close' : 'chat');
    if (button.content === 'text' && !open) {
      fab.replaceChildren(icon, this.text('span', 'fab-text', button.text));
    } else {
      fab.replaceChildren(icon);
    }
  }

  private createWindow(kind: WindowKind, placement: Placement): HTMLElement {
    const texts = this.textsOf(kind);
    const window = this.element('div', `win ${placement.className}`);
    window.setAttribute('role', 'dialog');
    window.setAttribute('data-kind', kind);
    window.setAttribute('aria-labelledby', `bh-title-${kind}`);
    if (placement.scrim !== 'none') {
      window.setAttribute('aria-modal', 'true');
    }
    const title = this.text('p', 'title', texts.title);
    title.id = `bh-title-${kind}`;
    const head = this.element('div', 'head');
    head.append(title, this.text('p', 'text', texts.text));
    const body = this.element('div', 'body');
    body.append(this.createMessengers());
    window.append(head, this.createCloseButton(), body);
    return window;
  }

  private textsOf(kind: WindowKind): { title: string; text: string } {
    const { settings } = this.options;
    if (kind === 'timer') {
      return settings.timerPopup;
    }
    return kind === 'exit' ? settings.exitPopup : settings.chooser;
  }

  private createCloseButton(): HTMLButtonElement {
    const close = this.element('button', 'close');
    close.type = 'button';
    close.setAttribute('aria-label', 'Закрыть');
    close.append(createIcon(this.document, 'close'));
    close.addEventListener('click', () => this.close());
    return close;
  }

  private createMessengers(): HTMLElement {
    const list = this.element('div', 'msgs');
    for (const messenger of this.options.messengers) {
      const button = this.element('button', 'msg');
      button.type = 'button';
      const label = this.element('span', 'label');
      label.append(
        this.text('span', 'name', messengerNames[messenger.platform]),
        this.text('span', 'hint', 'Откроется чат с нами'),
      );
      button.append(
        createIcon(this.document, messenger.platform, 'msg-icon'),
        label,
        createIcon(this.document, 'arrow', 'arrow'),
      );
      button.addEventListener('click', () => this.options.onMessengerClick(messenger));
      list.append(button);
    }
    return list;
  }

  private createScrim(placement: Placement): HTMLElement {
    const scrim = this.element('div', placement.scrim === 'light' ? 'scrim light' : 'scrim');
    scrim.addEventListener('click', () => this.close());
    return scrim;
  }

  private element<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className: string,
  ): HTMLElementTagNameMap[K] {
    const element = this.document.createElement(tag);
    element.className = className;
    return element;
  }

  // Текст из настроек: только textContent, никогда не разметка.
  private text<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className: string,
    value: string,
  ): HTMLElementTagNameMap[K] {
    const element = this.element(tag, className);
    element.textContent = value;
    return element;
  }
}
