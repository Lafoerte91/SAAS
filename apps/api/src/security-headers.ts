import type { FastifyInstance } from 'fastify';

// Заголовки безопасности для ответов API. Сервер отдаёт JSON, а не страницы,
// поэтому политика самая строгая: ничего не загружать и не встраиваться в чужие фреймы.
// Значения в одном месте: их ставят и хук onSend ниже, и обработчик ошибок разбора адреса
// (frameworkErrors в error-handlers.ts), на ответ которого хук onSend не срабатывает.
export const securityHeaders = {
  // Браузер не угадывает тип содержимого: JSON не будет выполнен как скрипт или HTML.
  'x-content-type-options': 'nosniff',
  // Адрес нашего сервера не уходит на другие сайты в заголовке Referer.
  'referrer-policy': 'no-referrer',
  // Браузер год ходит к серверу только по HTTPS (ТЗ 11: только HTTPS).
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  // default-src 'none': ответ ничего не загружает; frame-ancestors 'none': не встраивается во фрейм.
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
};

export function registerSecurityHeaders(app: FastifyInstance): void {
  // onSend выполняется перед отправкой любого ответа: успешного, 404 и ответа об ошибке.
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.headers(securityHeaders);
    return payload;
  });
}
