import Fastify, { type FastifyInstance } from 'fastify';
import type { HealthResponse } from '@saas/shared';
import { registerApi, type ApiSettings } from './api.ts';
import { registerCabinetPages, type CabinetFiles } from './cabinet-pages.ts';
import type { LogLevel } from './config.ts';
import { handleFrameworkError, registerErrorHandlers } from './error-handlers.ts';
import { loggerOptions, type LogStream } from './logger.ts';
import { registerSecurityHeaders } from './security-headers.ts';

export type AppOptions = {
  // Не задан: журнал выключен (так приложение собирают тесты).
  logLevel?: LogLevel;
  // Куда писать журнал. Не задан: stdout.
  logStream?: LogStream;
  // Адреса прокси, которым можно верить в X-Forwarded-For. Пусто: не верим никому.
  trustProxy?: string[];
  // Настройки кабинета. Не заданы: маршруты /api не подключаются (так каркас собирают тесты).
  cabinet?: ApiSettings;
  // Файлы собранного кабинета (TASK-026). Заданы только на боевом сервере:
  // в разработке кабинет раздаёт Vite.
  cabinetFiles?: CabinetFiles;
};

// Сборка приложения отдельно от запуска (server.ts):
// тесты создают приложение и шлют запросы без открытия порта.
export function buildApp(options: AppOptions = {}): FastifyInstance {
  const trustProxy = options.trustProxy ?? [];

  const app = Fastify({
    logger: loggerOptions(options.logLevel, options.logStream),
    // Только явный список адресов. true (верить всем) нельзя: тогда любой клиент
    // подделает свой адрес заголовком X-Forwarded-For.
    trustProxy: trustProxy.length > 0 ? trustProxy : false,
    // Свой ответ на ошибки разбора адреса: без него Fastify повторяет адрес в ответе.
    frameworkErrors: handleFrameworkError,
  });

  registerSecurityHeaders(app);
  registerErrorHandlers(app);

  app.get('/health', async (): Promise<HealthResponse> => {
    return { status: 'ok' };
  });

  if (options.cabinet !== undefined) {
    registerApi(app, options.cabinet);
  }
  if (options.cabinetFiles !== undefined) {
    registerCabinetPages(app, options.cabinetFiles);
  }

  return app;
}
