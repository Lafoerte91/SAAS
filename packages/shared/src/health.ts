import { z } from 'zod';

// Ответ проверочного маршрута GET /health.
// Схема общая: сервер по ней отвечает, а тесты и кабинет по ней проверяют ответ.
export const healthResponseSchema = z.object({
  status: z.literal('ok'),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;
