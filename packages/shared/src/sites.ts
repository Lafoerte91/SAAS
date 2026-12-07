import { z } from 'zod';

// Схемы сайтов клиента (ТЗ 6.2, TASK-021). Общие: сервер проверяет по ним запросы
// и собирает ответы, кабинет проверяет форму и ответ сервера.

// ---------- Домен ----------

const domainError = 'Введите только домен, например site.ru: без https://, пути, порта и звёздочки';

// Предел длины до разбора: строку в 10 000 символов не нужно отдавать разборщику адресов.
// 253 символа: предел длины имени хоста в DNS; запас на кириллицу до перевода в punycode.
const MAX_DOMAIN_INPUT = 300;
const MAX_HOSTNAME = 253;

// Символы, которых в имени хоста быть не может: схема и порт (:), путь (/ \), параметры (? #),
// логин (@), звёздочка, %-коды, пробелы. Решение TASK-021: адрес вида https://site.ru/page
// не сводится к site.ru, а отклоняется с понятной ошибкой. Почему: правило «только домен»
// проще объяснить и проверить, чем угадывать, что человек имел в виду в любом адресе.
const forbiddenInDomain = /[:/\\?#@*%\s[\]]/;

// Часть имени: латиница, цифры, дефис не в начале и не в конце, до 63 символов.
const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
// Не меньше двух частей, последняя (зона) не только из цифр: так отсекаются IP-адреса.
const hostnamePattern = new RegExp(`^(?:${label}\\.)+(?=[a-z0-9-]*[a-z])${label}$`);

// Имя хоста в нижнем регистре и в punycode или null, если это не имя хоста.
// Перевод IDN в punycode делает встроенный в Node и браузер разбор адресов (URL),
// своего кода перевода нет. URL заодно приводит к нижнему регистру.
function toAsciiHostname(value: string): string | null {
  if (value === '' || forbiddenInDomain.test(value)) {
    return null;
  }
  let hostname: string;
  try {
    hostname = new URL(`http://${value}/`).hostname;
  } catch {
    return null;
  }
  return hostname.length <= MAX_HOSTNAME && hostnamePattern.test(hostname) ? hostname : null;
}

// Домен сайта: только имя хоста. www. не отрезается: сохраняется так, как ввёл человек
// (поддомены разрешаются при проверке Origin, TASK-022).
export const siteDomainSchema = z
  .string({ error: domainError })
  .trim()
  .max(MAX_DOMAIN_INPUT, { error: domainError })
  .transform((value, context) => {
    const hostname = toAsciiHostname(value);
    if (hostname === null) {
      context.addIssue({ code: 'custom', message: domainError });
      return z.NEVER;
    }
    return hostname;
  });

// ---------- Номер счётчика Метрики ----------

const counterError = 'Номер счётчика: только цифры, не больше 12';

// Пустая строка и null: счётчика нет (null). 12 цифр с запасом: номера счётчиков сейчас 8–9 цифр.
export const metrikaCounterIdSchema = z
  .string({ error: counterError })
  .trim()
  .regex(/^[0-9]{0,12}$/, { error: counterError })
  .transform((value) => (value === '' ? null : value))
  .nullable();

// ---------- Ключ сайта ----------

const SITE_KEY_LENGTH = 24;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

// Ключ сайта: 24 символа A-Z a-z 0-9 (идёт в адрес скрипта). 24 * log2(62) ≈ 142,9 бита.
export const siteKeySchema = z.string().regex(/^[A-Za-z0-9]{24}$/);

// Случайный ключ сайта. Байты 248–255 пропускаются: 248 делится на 62 нацело,
// поэтому все 62 символа равновероятны (без пропуска первые символы выпадали бы чаще).
export function generateSiteKey(): string {
  let key = '';
  while (key.length < SITE_KEY_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(32))) {
      if (byte >= 248) {
        continue;
      }
      key += ALPHABET.charAt(byte % 62);
      if (key.length === SITE_KEY_LENGTH) {
        break;
      }
    }
  }
  return key;
}

// ---------- Запросы и ответы ----------

export const createSiteRequestSchema = z.object({
  domain: siteDomainSchema,
  metrikaCounterId: metrikaCounterIdSchema.optional().transform((value) => value ?? null),
});

export const updateSiteRequestSchema = z.object({
  domain: siteDomainSchema,
  metrikaCounterId: metrikaCounterIdSchema,
});

export type CreateSiteRequest = z.input<typeof createSiteRequestSchema>;
export type UpdateSiteRequest = z.input<typeof updateSiteRequestSchema>;

// Статус установки: installed, если скрипт сайта присылал сигнал недавно (TASK-022 пишет время).
export const installationStatuses = ['installed', 'not_found'] as const;

export const siteSchema = z.object({
  id: z.uuid(),
  domain: z.string(),
  siteKey: siteKeySchema,
  metrikaCounterId: z.string().nullable(),
  installation: z.object({
    status: z.enum(installationStatuses),
    // Время последнего сигнала скрипта (ISO 8601) или null, если сигналов не было.
    lastSeenAt: z.iso.datetime({ offset: true }).nullable(),
  }),
  createdAt: z.iso.datetime({ offset: true }),
});

export type Site = z.infer<typeof siteSchema>;

export const siteListResponseSchema = z.object({ sites: z.array(siteSchema) });
export const siteResponseSchema = z.object({ site: siteSchema });

// Страница сайта: сам сайт и адрес скрипта виджета для кода вставки (адрес задаёт сервер).
export const siteDetailResponseSchema = z.object({
  site: siteSchema,
  widgetScriptUrl: z.url({ protocol: /^https?$/ }),
});

export type SiteDetailResponse = z.infer<typeof siteDetailResponseSchema>;
