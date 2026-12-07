import type { FastifyInstance } from 'fastify';
import { devLettersResponseSchema, type DevLettersResponse } from '@saas/shared';
import type { MemoryMailer } from './mailer.ts';

// Маршрут разработки «последние письма» (TASK-020): письма из заглушки MemoryMailer,
// последние первыми. Нужен для ручной проверки регистрации и сброса пароля, пока нет
// сервиса писем (В-7). Подключается только при DEV_LETTERS=true и не при NODE_ENV=production
// (решает loadConfig, config.ts): в письмах ссылки с одноразовыми токенами входа.
export function registerDevLettersRoute(api: FastifyInstance, mailer: MemoryMailer): void {
  api.get('/dev/letters', async (): Promise<DevLettersResponse> =>
    devLettersResponseSchema.parse({ letters: [...mailer.sent].reverse() }),
  );
}
