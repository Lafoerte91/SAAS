import { z } from 'zod';

// Схемы запросов и ответов входа в кабинет (TASK-019). Общие: сервер по ним проверяет
// запросы и собирает ответы, кабинет (TASK-020) по ним же проверяет форму и ответ.
// У каждой строки верхняя граница длины (правило 5 docs/security/TASK-016.md).

// Почта: без пробелов по краям и в нижнем регистре (требование 2 docs/security/TASK-014.md).
// 254 символа: предел длины адреса почты.
export const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

// Новый пароль: не короче 10 символов (ТЗ 6.1). Верхняя граница: длинный пароль
// заставил бы сервер дольше считать хеш.
export const newPasswordSchema = z.string().min(10).max(256);

// Пароль при входе: только верхняя граница, правило длины проверялось при его создании.
export const passwordSchema = z.string().min(1).max(256);

// Токен из ссылки письма: 32 байта в base64url.
export const linkTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

// Согласие с политикой обработки данных (TASK-032): только true. Строка "true" или 1
// не согласие. Редакцию политики сервер берёт из своих настроек, не из запроса:
// лишние поля тела z.object отбрасывает.
export const registerRequestSchema = z.object({
  email: emailSchema,
  password: newPasswordSchema,
  consent: z.literal(true),
});
export const loginRequestSchema = z.object({ email: emailSchema, password: passwordSchema });
export const emailRequestSchema = z.object({ email: emailSchema });
export const linkTokenRequestSchema = z.object({ token: linkTokenSchema });
export const resetPasswordRequestSchema = z.object({
  token: linkTokenSchema,
  password: newPasswordSchema,
});
export const switchAccountRequestSchema = z.object({ accountId: z.uuid() });

export const accountOfUserSchema = z.object({
  accountId: z.uuid(),
  name: z.string(),
  role: z.enum(['owner', 'member']),
});

// Ответ GET /api/me. Только перечисленные поля: хеша пароля и сессии здесь нет.
export const meResponseSchema = z.object({
  user: z.object({ id: z.uuid(), email: z.string() }),
  accounts: z.array(accountOfUserSchema),
  currentAccount: accountOfUserSchema.nullable(),
});

export type MeResponse = z.infer<typeof meResponseSchema>;

// Адрес политики обработки данных (TASK-032): только https и без логина в адресе.
// Почему схема общая: тот же адрес сервер проверяет в настройках, а кабинет в ответе,
// прежде чем поставить его в ссылку (javascript: в href выполнил бы код).
export const privacyPolicyUrlSchema = z
  .string()
  .trim()
  .max(2000)
  .pipe(z.url({ protocol: /^https$/ }))
  // Zod вызывает refine и после ошибки формата, поэтому сначала URL.canParse:
  // иначе new URL бросил бы исключение вместо ответа «не годится».
  .refine((value) => {
    if (!URL.canParse(value)) {
      return false;
    }
    const url = new URL(value);
    return url.username === '' && url.password === '';
  });

// Обозначение редакции политики, например дата: одна строка до 100 символов.
export const privacyPolicyVersionSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((value) => !/[\r\n]/.test(value));

// Ответ GET /api/public-settings: публичные настройки для страниц без входа. Без секретов.
// null: настройка на сервере не задана.
export const publicSettingsResponseSchema = z.object({
  privacyPolicyUrl: privacyPolicyUrlSchema.nullable(),
  privacyPolicyVersion: privacyPolicyVersionSchema.nullable(),
});

export type PublicSettingsResponse = z.infer<typeof publicSettingsResponseSchema>;
