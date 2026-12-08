import { parseUrl } from './url.ts';
import { parseSiteKey } from './validate.ts';

// Ключ сайта и адрес сервера из тега <script>, которым подключён виджет (код вставки
// из кабинета: <script async src=".../api/widget.js" data-site-key="...">).

export type ScriptConfig = { siteKey: string; apiOrigin: string };

// Путь скрипта на сервере (WIDGET_SCRIPT_PATH в apps/api/src/modules/sites/routes.ts).
const SCRIPT_PATH = '/api/widget.js';

// current: document.currentScript, прочитанный при запуске скрипта (позже он null).
// Запасной путь, если его нет (скрипт вставлен необычным способом): первый тег
// с data-site-key, у которого адрес ведёт на /api/widget.js.
export function readScriptConfig(
  current: HTMLOrSVGScriptElement | null,
  document: Document,
): ScriptConfig | null {
  const script = current instanceof HTMLScriptElement ? current : findWidgetScript(document);
  if (script === null) {
    return null;
  }
  const siteKey = parseSiteKey(script.dataset['siteKey']);
  const src = parseUrl(script.src);
  if (siteKey === null || src === null) {
    return null;
  }
  // Адрес сервера: откуда загружен сам скрипт. Так код вставки не содержит лишних адресов.
  return { siteKey, apiOrigin: src.origin };
}

function findWidgetScript(document: Document): HTMLScriptElement | null {
  const candidates = document.querySelectorAll<HTMLScriptElement>('script[data-site-key]');
  for (const script of candidates) {
    if (parseUrl(script.src)?.pathname === SCRIPT_PATH) {
      return script;
    }
  }
  return null;
}
