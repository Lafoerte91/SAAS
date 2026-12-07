// Код для вставки на сайт клиента: одна строка <script> (ТЗ 6.2).
// async: скрипт грузится параллельно со страницей и не задерживает её (ТЗ 7.1).
// Адрес скрипта присылает сервер (настройка CABINET_URL), ключ сайта: из ответа о сайте.
// Оба значения уже проверены схемами, но в атрибут HTML всё равно идут экранированными:
// кавычка в адресе иначе закончила бы атрибут.
export function embedCode(scriptUrl: string, siteKey: string): string {
  return `<script async src="${escapeAttribute(scriptUrl)}" data-site-key="${escapeAttribute(siteKey)}"></script>`;
}

function escapeAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}
