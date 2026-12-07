import { z } from 'zod';

// Ответ маршрута разработки GET /api/dev/letters (TASK-020): последние письма из заглушки
// MemoryMailer, последние первыми. Нужен для ручной проверки, пока нет сервиса писем (В-7).
// На боевом сервере маршрута нет (NODE_ENV=production).

export const devLetterSchema = z.object({
  to: z.string(),
  subject: z.string(),
  text: z.string(),
});

export const devLettersResponseSchema = z.object({ letters: z.array(devLetterSchema) });

export type DevLettersResponse = z.infer<typeof devLettersResponseSchema>;
