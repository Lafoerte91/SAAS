import { z } from 'zod';
import { botUsernameSchema, messengerPlatforms } from './widget-api.ts';

// Схемы ботов клиента (ТЗ 7.6, TASK-024). Сервер проверяет по ним запросы кабинета
// и собирает ответы, кабинет проверяет форму и ответ сервера.

// ---------- Токен ----------

// Вид токена Telegram. В документации формата нет, только пример
// «110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw» (https://core.telegram.org/bots/features,
// раздел про BotFather): число, двоеточие, строка из букв, цифр, _ и -.
// Проверка вида нужна до запроса к Telegram: токен стоит в адресе запроса
// (https://api.telegram.org/bot<токен>/getMe), и косая черта или ? в нём увели бы запрос
// на другой адрес. Настоящую проверку делает сам Telegram (getMe).
// Пределы длины наши, с запасом: в примере 9 цифр и 35 символов.
const tokenError = 'Токен выглядит так: 123456789:AAH…. Скопируйте его из BotFather целиком';

export const botTokenSchema = z
  .string({ error: tokenError })
  .trim()
  .regex(/^[0-9]{1,20}:[A-Za-z0-9_-]{20,200}$/, { error: tokenError });

export const connectBotRequestSchema = z.object({ token: botTokenSchema });

// ---------- Приветствие ----------

// Предел наш: в Telegram текст сообщения до 4096 символов (sendMessage),
// приветствию хватит 1000.
export const botWelcomeLimits = { max: 1000 } as const;

export const defaultWelcomeText = 'Здравствуйте! Напишите ваш вопрос, мы ответим здесь.';

const welcomeError = `Приветствие: от 1 до ${botWelcomeLimits.max} символов`;

export const welcomeTextSchema = z
  .string({ error: welcomeError })
  .trim()
  .min(1, { error: welcomeError })
  .max(botWelcomeLimits.max, { error: welcomeError });

export const updateBotRequestSchema = z.object({ welcomeText: welcomeTextSchema });

// ---------- Привязка к сайтам ----------

// Предел как у числа сайтов в аккаунте (MAX_SITES_PER_ACCOUNT на сервере).
const MAX_SITE_IDS = 50;

// Полный список сайтов, к которым привязан бот. Повторы убираются, номера в нижнем регистре.
export const botSitesRequestSchema = z.object({
  siteIds: z
    .array(z.uuid())
    .max(MAX_SITE_IDS)
    .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))]),
});

// ---------- Ответы ----------

// active: вебхук стоит, сообщения принимаются. disconnected: бот отключён клиентом
// или Telegram ответил «токен недействителен» (ТЗ 10).
export const botStatuses = ['active', 'disconnected'] as const;

// Бот в кабинете. Токена и секрета вебхука здесь нет и не будет: кабинет видит только
// имя бота из ответа Telegram и статус.
export const clientBotSchema = z.object({
  id: z.uuid(),
  platform: z.enum(messengerPlatforms),
  username: botUsernameSchema,
  status: z.enum(botStatuses),
  welcomeText: z.string(),
  siteIds: z.array(z.uuid()),
  createdAt: z.iso.datetime({ offset: true }),
});

export type ClientBot = z.infer<typeof clientBotSchema>;

// enabled: false, если на сервере не заданы ключ шифрования или публичный адрес.
export const botListResponseSchema = z.object({
  bots: z.array(clientBotSchema),
  enabled: z.boolean(),
});

export const botResponseSchema = z.object({ bot: clientBotSchema });

export type BotListResponse = z.infer<typeof botListResponseSchema>;
