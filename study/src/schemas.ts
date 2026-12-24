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

// Новый сайт (шаг 8): только домен, без http:// и без пути. Хозяина (user_id) в теле нет:
// он берётся из сессии, иначе можно было бы создать сайт от чужого имени.
export const createSiteSchema = z.object({
  domain: z
    .string()
    .trim()
    .toLowerCase()
    .max(253)
    .regex(/^([a-z0-9-]+\.)+[a-z]{2,}$/),
});

// Визит (шаг 9): что скрипт виджета присылает при нажатии кнопки. Всё это написано
// посетителем или его браузером, поэтому у каждого поля есть граница длины.
export const createVisitSchema = z.object({
  platform: z.enum(['telegram', 'max']),
  utmSource: z.string().max(200).optional(),
  pageUrl: z.string().max(2048).pipe(z.url()).optional(),
});
