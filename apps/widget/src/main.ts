import { readScriptConfig } from './script-tag.ts';
import { startWidget } from './widget.ts';

// Точка входа скрипта виджета. Скрипт подключается на чужих сайтах, поэтому любая
// ошибка гасится молча: сайт клиента должен работать, даже если виджет сломался.
// document.currentScript читается сразу: после первого await он уже null.
try {
  const script = readScriptConfig(document.currentScript, document);
  if (script !== null) {
    startWidget(script).catch(() => {});
  }
} catch {
  // Виджет не запустился: сайт работает как раньше.
}
