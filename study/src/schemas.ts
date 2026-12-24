import { z } from 'zod';

export const registerSchema = z.object({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  password: z.string().min(10).max(256),
  consent: z.literal(true)
});

// Вход (шаг 6). Почта нормализуется так же, как при регистрации. У пароля только верхняя
// граница: правило «не короче 10» проверялось при создании пароля (так же устроен настоящий сервис).
export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  password: z.string().min(1).max(256),
});
