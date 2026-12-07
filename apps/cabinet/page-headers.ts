// Заголовки, которые сервер разработки и предпросмотр Vite добавляют к страницам кабинета.
// Referrer-Policy: no-referrer: адрес страницы не уходит на другие сайты в заголовке Referer
// (требование 13 docs/security/TASK-014.md, страницы ссылок из писем). То же правило задано
// в index.html тегом meta: он действует, где бы ни лежала сборка кабинета.
export const pageHeaders = { 'Referrer-Policy': 'no-referrer' };
