import type { WidgetSettings } from '@saas/shared';

// Стили виджета внутри Shadow DOM: стили сайта на виджет не действуют, стили виджета
// на сайт тоже. Размеры, отступы и цвета из макета «Строгий» (docs/design/widget-mockups.html).
// Значения из настроек (цвет, отступы) сюда не вставляются: они приходят переменными
// --bh-accent, --bh-ink, --bh-x, --bh-y на корневом элементе (view.ts).

// z-index почти максимальный: виджет должен быть поверх элементов сайта.
const baseCss = `
:host { all: initial; }
.bh {
  --bh-font: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --bh-text: #0F172A; --bh-text-2: #334155; --bh-muted: #5B6778; --bh-tg: #229ED9;
  --bh-fab-size: 56px;
  font-family: var(--bh-font); font-size: 16px; line-height: 1.5; color: var(--bh-text);
}
.bh *, .bh *::before, .bh *::after { box-sizing: border-box; }
.fab {
  position: fixed; z-index: 2147483000; bottom: var(--bh-y); right: var(--bh-x);
  display: inline-flex; align-items: center; justify-content: center; gap: 10px;
  width: var(--bh-fab-size); height: var(--bh-fab-size); margin: 0; padding: 0; border: 0;
  background: var(--bh-accent); color: var(--bh-ink); font: 600 15px/1 var(--bh-font); cursor: pointer;
}
.left .fab { left: var(--bh-x); right: auto; }
.fab svg { width: 28px; height: 28px; flex: none; }
.fab.with-text { width: auto; height: 52px; padding: 0 22px 0 18px; }
.fab.with-text svg { width: 22px; height: 22px; }
.fab.open { width: var(--bh-fab-size); height: var(--bh-fab-size); padding: 0; }
.fab.open svg { width: 24px; height: 24px; }
.fab.open .fab-text { display: none; }
.fab-text { white-space: nowrap; }
.dot { fill: var(--bh-accent); }
.fab:focus-visible, .close:focus-visible, .msg:focus-visible {
  outline: 3px solid var(--bh-text); outline-offset: 2px;
}
.win {
  position: fixed; z-index: 2147483002; overflow: auto; max-height: calc(100vh - 24px);
  background: #FFFFFF; color: var(--bh-text); font-family: var(--bh-font); text-align: left;
}
.head { padding: 20px 56px 4px 22px; }
.title { margin: 0 0 6px; font-size: 17px; font-weight: 650; line-height: 1.25; }
.text { margin: 0; font-size: 15px; line-height: 1.45; color: var(--bh-text-2); }
.body { padding: 14px 22px 16px; }
.close {
  position: absolute; top: 8px; right: 8px; width: 44px; height: 44px; margin: 0; padding: 0;
  display: flex; align-items: center; justify-content: center;
  border: 0; border-radius: 50%; background: transparent; color: #64748B; cursor: pointer;
}
.close:hover { background: #F1F5F9; color: var(--bh-text); }
.close svg { width: 18px; height: 18px; }
.msgs { display: grid; gap: 10px; }
.msg {
  display: flex; align-items: center; gap: 12px; width: 100%; min-height: 56px; margin: 0;
  padding: 10px 14px; color: var(--bh-text); font: inherit; text-align: left; cursor: pointer;
}
.msg-icon { width: 34px; height: 34px; flex: none; color: var(--bh-tg); }
.glyph { fill: #FFFFFF; }
.label { flex: 1; display: flex; flex-direction: column; min-width: 0; }
.name { font-size: 16px; font-weight: 600; line-height: 1.25; }
.hint { font-size: 13px; color: var(--bh-muted); line-height: 1.3; }
.arrow { width: 18px; height: 18px; flex: none; color: #94A3B8; }
.corner {
  width: 344px; max-width: calc(100vw - 24px); right: var(--bh-x);
  bottom: calc(var(--bh-y) + var(--bh-fab-size) + 14px);
}
.left .corner { left: var(--bh-x); right: auto; }
.float { left: 12px; right: 12px; bottom: calc(var(--bh-y) + var(--bh-fab-size) + 12px); }
.modal { width: 432px; max-width: calc(100vw - 24px); left: 50%; top: 50%; transform: translate(-50%, -50%); }
.modal .head { padding: 28px 60px 4px 28px; }
.modal .title { font-size: 22px; margin-bottom: 8px; }
.modal .text { font-size: 16px; }
.modal .body { padding: 18px 28px 22px; }
.sheet { left: 0; right: 0; bottom: 0; }
.sheet .body { padding-bottom: 34px; }
.scrim { position: fixed; z-index: 2147483001; inset: 0; background: rgba(15, 23, 42, .45); }
.scrim.light { background: rgba(15, 23, 42, .28); }
`;

// Вариант «Строгий»: ровные списки, тонкие рамки, полоса цвета сайта над заголовком.
const strictCss = `
.fab { border-radius: 16px; box-shadow: 0 2px 4px rgba(15, 23, 42, .10), 0 6px 16px rgba(15, 23, 42, .16); }
.fab.with-text { border-radius: 12px; }
.fab.open { border-radius: 16px; }
.win {
  border: 1px solid #E2E8F0; border-radius: 12px;
  box-shadow: 0 2px 4px rgba(15, 23, 42, .06), 0 12px 32px rgba(15, 23, 42, .14);
}
.sheet { border-radius: 12px 12px 0 0; border-bottom: 0; }
.head { border-top: 4px solid var(--bh-accent); }
.close { top: 12px; }
.msg { border: 1px solid #E2E8F0; border-radius: 10px; background: #FFFFFF; }
.msg:hover { background: #F8FAFC; border-color: #CBD5E1; }
`;

// Стиль выбирается настройкой style (ТЗ 14.1). Новый стиль: новое значение в схеме
// настроек (packages/shared) и строка здесь.
const styleCss: Record<WidgetSettings['style'], string> = { strict: strictCss };

export function widgetCss(style: WidgetSettings['style']): string {
  return baseCss + styleCss[style];
}
