import { BlockList } from 'node:net';
import { z } from 'zod';
import { privacyPolicyUrlSchema, privacyPolicyVersionSchema } from '@saas/shared';
import { Secret } from './secret.ts';

// Уровни журнала pino, от самого тихого к самому подробному. silent выключает журнал.
export const logLevels = ['silent', 'fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const;
export type LogLevel = (typeof logLevels)[number];

// Самые широкие подсети, которые разрешаем. Подсеть шире почти равна «доверять всем»:
// например 0.0.0.0/1 и 128.0.0.0/1 вместе покрывают все адреса IPv4.
const minPrefixIpv4 = 8;
const minPrefixIpv6 = 32;

// Адреса IPv4 в записи IPv6 (::ffff:1.2.3.4). Библиотека proxy-addr (через неё Fastify
// разбирает X-Forwarded-For) сравнивает адрес IPv4 клиента и с такими подсетями,
// поэтому ::ffff:0:0/96 означает «доверять всем IPv4».
// BlockList встроен в Node.js и сам понимает все формы записи IPv6.
const ipv4MappedRange = new BlockList();
ipv4MappedRange.addSubnet('::ffff:0:0', 96, 'ipv6');

// Подсеть записана как «адрес/префикс»; после проверки схемой формат уже верный.
function splitSubnet(subnet: string): { address: string; prefix: number } {
  const [address = '', prefix = ''] = subnet.split('/');
  return { address, prefix: Number(prefix) };
}

// Пересекается ли подсеть IPv6 с адресами IPv4 в записи IPv6. Проверяем в обе стороны:
// подсеть внутри ::ffff:0:0/96 (::ffff:10.0.0.0/104) или содержит её целиком (::/32).
function overlapsIpv4Mapped(subnet: string): boolean {
  const { address, prefix } = splitSubnet(subnet);
  const ownRange = new BlockList();
  ownRange.addSubnet(address, prefix, 'ipv6');
  return ipv4MappedRange.check(address, 'ipv6') || ownRange.check('::ffff:0:0', 'ipv6');
}

// Подсеть разрешена, если она не шире заданного префикса, а для IPv6 ещё
// и не касается адресов IPv4 в записи IPv6.
function isAllowedIpv4Subnet(subnet: string): boolean {
  return splitSubnet(subnet).prefix >= minPrefixIpv4;
}

function isAllowedIpv6Subnet(subnet: string): boolean {
  return splitSubnet(subnet).prefix >= minPrefixIpv6 && !overlapsIpv4Mapped(subnet);
}

// pipe: проверка ширины идёт только после того, как формат подсети верный.
// Иначе Zod вызвал бы её и для строки вроде «true», и BlockList упал бы своей ошибкой.
const ipv4SubnetSchema = z.cidrv4().pipe(z.string().refine(isAllowedIpv4Subnet));
const ipv6SubnetSchema = z.cidrv6().pipe(z.string().refine(isAllowedIpv6Subnet));

// Один адрес прокси: IP-адрес или подсеть.
// В текст ошибки значение не подставляется: там может оказаться что-то лишнее.
// Примеров адресов в тексте тоже нет: если пример совпадает с допустимым значением,
// тест «значение не попало в ошибку» для него ничего не доказывает. Примеры в .env.example.
const proxyAddressSchema = z.union([z.ipv4(), z.ipv6(), ipv4SubnetSchema, ipv6SubnetSchema], {
  error:
    'ожидается IP-адрес или подсеть (примеры в .env.example); ' +
    'подсеть IPv4 не шире /8, IPv6 не шире /32, подсети ::ffff: нельзя',
});

// TRUST_PROXY: адреса через запятую. Не задано: пустой список, прокси не доверяем.
const trustProxySchema = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== ''),
  )
  .pipe(z.array(proxyAddressSchema));

// Подключение к PostgreSQL, разобранное из DATABASE_URL.
// Почему адрес разбирается на части, а не передаётся драйверу строкой: в строке лежит пароль.
// Строку легко случайно записать в журнал (драйвер хранит её в своих настройках как обычное поле),
// а пароль здесь завёрнут в Secret и при любом выводе показывается как [REDACTED].
export type DatabaseSettings = {
  host: string;
  port: number;
  user: string;
  database: string;
  password: Secret;
};

const DEFAULT_POSTGRES_PORT = 5432;

// Раскодировать %-последовательности. Неверная последовательность (%zz): null, а не исключение.
function decodePart(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

// Части адреса postgres://пользователь:пароль@узел:порт/база или null, если адрес не годится.
// Параметры после «?» не принимаем: драйвер pg читает из них настройки (в том числе пароль
// и пути к файлам ключей), а при ошибке в параметре печатает его значение в тексте ошибки.
function parseDatabaseUrl(value: string): DatabaseSettings | null {
  if (!URL.canParse(value)) {
    return null;
  }
  const url = new URL(value);
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    return null;
  }
  if (url.search !== '' || url.hash !== '') {
    return null;
  }
  const user = decodePart(url.username);
  const password = decodePart(url.password);
  const database = decodePart(url.pathname.slice(1));
  // Адрес IPv6 записывается в квадратных скобках ([::1]), драйверу нужен без них.
  const host = url.hostname.replace(/^\[(.+)\]$/, '$1');
  if (!user || !password || !database || database.includes('/') || host === '') {
    return null;
  }
  const port = url.port === '' ? DEFAULT_POSTGRES_PORT : Number(url.port);
  return { host, port, user, database, password: new Secret(password) };
}

// DATABASE_URL не обязателен: без него сервер запускается без базы (так работают тесты каркаса,
// /health базу не трогает). В текст ошибки значение не подставляется: в нём пароль.
const databaseUrlSchema = z
  .string()
  .optional()
  .transform((value) => (value === undefined ? undefined : parseDatabaseUrl(value)))
  .pipe(
    z.custom<DatabaseSettings | undefined>((value) => value !== null, {
      error:
        'ожидается адрес вида postgres://пользователь:пароль@узел:порт/база ' +
        '(пользователь, пароль и база обязательны, параметры после ? не принимаются)',
    }),
  );

// Адрес кабинета: только схема http/https, узел и порт (то, что браузер шлёт в заголовке Origin).
// Без пути, логина, параметров. null: адрес не годится.
function parseOrigin(value: string): string | null {
  if (!URL.canParse(value)) {
    return null;
  }
  const url = new URL(value);
  const isHttp = url.protocol === 'https:' || url.protocol === 'http:';
  const onlyOrigin =
    url.username === '' &&
    url.password === '' &&
    url.pathname === '/' &&
    url.search === '' &&
    url.hash === '' &&
    !value.includes('?') &&
    !value.includes('#');
  return isHttp && onlyOrigin ? url.origin : null;
}

// В текст ошибки значение не подставляется: в переменную по ошибке может попасть секрет.
const originError =
  'ожидается адрес вида https://узел или https://узел:порт, без пути и параметров';
const originSchema = z
  .string()
  .trim()
  .transform(parseOrigin)
  .pipe(z.string({ error: originError }));

// CABINET_ORIGINS: адреса через запятую. Не задано: undefined, тогда берётся CABINET_URL.
const originListSchema = z
  .string()
  .optional()
  .transform((value) =>
    value === undefined
      ? undefined
      : value
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item !== ''),
  )
  .pipe(z.array(originSchema).optional());

// Ключ шифрования токенов ботов (TASK-024, ТЗ 9): AES-256-GCM, 32 байта в виде
// 64 шестнадцатеричных символов (так его выдаёт openssl rand -hex 32).
// Значение сразу завёрнуто в Secret: при выводе настроек оно не видно.
const encryptionKeySchema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{64}$/, {
    error: 'ожидается 32 байта в виде 64 шестнадцатеричных символов (openssl rand -hex 32)',
  })
  .transform((value) => new Secret(value));

// Публичный адрес сервера для вебхуков (TASK-024). Telegram принимает вебхуки только
// по HTTPS (docs/research/telegram-bot-api.md, раздел 4), поэтому только https.
const publicUrlError = 'ожидается адрес вида https://узел или https://узел:порт, без пути';
const publicUrlSchema = z
  .string()
  .trim()
  .transform(parseOrigin)
  .pipe(z.string({ error: publicUrlError }).startsWith('https://', { error: publicUrlError }));

// Настройки писем по SMTP (TASK-030). Ни в одном значении нет переводов строки: логин и адреса
// уходят в команды SMTP и заголовки письма, и перевод строки дал бы подставить свою команду
// или заголовок. В текст ошибки значения не подставляются: в пароль и заголовок мог попасть секрет.
const noLineBreaks = (value: string) => !/[\r\n]/.test(value);
const smtpHostSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9.-]+$/, { error: 'ожидается имя узла, например smtp.example.ru' });
const smtpUserSchema = z
  .string()
  .trim()
  .min(1)
  .refine(noLineBreaks, { error: 'перевод строки в логине не допускается' });
const smtpPasswordSchema = z
  .string()
  .trim()
  .min(1)
  .refine(noLineBreaks, { error: 'перевод строки в ключе не допускается' })
  .transform((value) => new Secret(value));
const smtpFromSchema = z.email({ error: 'ожидается адрес почты, например noreply@example.ru' });

// SMTP_EXTRA_HEADER: «X-Имя: значение». Только заголовки X-... (сервис писем сохраняет только
// их, docs/research/email-service.md), значение из видимых символов ASCII.
// Почему настройкой, а не в коде: заголовок свой у каждого сервиса писем (у Unisender Go
// это X-UNISENDER-GO), а код не должен зависеть от того, какой сервис выбран.
const MAX_EXTRA_HEADER_LENGTH = 900;
const extraHeaderError =
  'ожидается «X-Имя: значение» до 900 символов, имя из латиницы, цифр и -, ' +
  'значение из символов ASCII';
function parseExtraHeader(value: string): { name: string; value: string } | null {
  const match = /^(X-[A-Za-z0-9-]+):[ \t]*([\x21-\x7e][\x20-\x7e]*)$/.exec(value.trim());
  if (match?.[1] === undefined || match[2] === undefined) {
    return null;
  }
  // Строка письма не длиннее 998 символов (RFC 5322), заголовок не переносится: берём с запасом.
  if (value.length > MAX_EXTRA_HEADER_LENGTH) {
    return null;
  }
  return { name: match[1], value: match[2].trimEnd() };
}
const extraHeaderSchema = z
  .string()
  .transform(parseExtraHeader)
  .pipe(
    z.custom<{ name: string; value: string }>((value) => value !== null, {
      error: extraHeaderError,
    }),
  );

// Настройка, проверенная общей схемой (packages/shared), с одним своим текстом ошибки.
// Почему не сама схема: её тексты разные для разных ошибок, а здесь нужен один понятный
// текст для человека, который заполняет .env. Значение в текст не подставляется.
function settingFrom(schema: z.ZodType<string, string>, error: string) {
  return z.string().transform((value, ctx) => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      ctx.addIssue({ code: 'custom', message: error });
      return z.NEVER;
    }
    return parsed.data;
  });
}

// Общие пределы писем по умолчанию: с запасом к ожидаемым «десяткам–сотням писем в месяц»
// (docs/research/email-service.md) и далеко от тарифа 6 000 в месяц.
export const defaultMailLimits = { hourly: 60, daily: 300 } as const;

// Схема переменных окружения сервера.
// Переменные всегда приходят строками, поэтому PORT превращаем в число через coerce.
const envSchema = z.object({
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(logLevels).default('info'),
  TRUST_PROXY: trustProxySchema,
  DATABASE_URL: databaseUrlSchema,
  CABINET_URL: originSchema.optional(),
  CABINET_ORIGINS: originListSchema,
  // Название сервиса в письмах. Пока владелец не выбрал название (ТЗ 14.1), общее слово.
  // Без переводов строки: название уходит в тему и имя отправителя письма (Н-3, TASK-030).
  SERVICE_NAME: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine(noLineBreaks, { error: 'перевод строки в названии не допускается' })
    .default('Сервис'),
  // Маршрут разработки «последние письма» (TASK-020). Только точные значения true и false.
  DEV_LETTERS: z.enum(['true', 'false']).default('false'),
  BOT_TOKEN_ENCRYPTION_KEY: encryptionKeySchema.optional(),
  PUBLIC_URL: publicUrlSchema.optional(),
  // Только точные значения (TASK-034): опечатка вроде «Production» иначе молча включила бы
  // режим разработки на боевом сервере (без обязательных настроек и с DEV_LETTERS).
  NODE_ENV: z
    .enum(['production', 'development', 'test'], {
      error: 'ожидается production, development или test',
    })
    .optional(),
  // Общие пределы отправленных писем на весь сервер (С-1, TASK-030): каждое письмо платное.
  MAIL_HOURLY_LIMIT: z.coerce.number().int().min(1).max(10_000).default(defaultMailLimits.hourly),
  MAIL_DAILY_LIMIT: z.coerce.number().int().min(1).max(100_000).default(defaultMailLimits.daily),
  SMTP_HOST: smtpHostSchema.optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  SMTP_USER: smtpUserSchema.optional(),
  SMTP_PASSWORD: smtpPasswordSchema.optional(),
  SMTP_FROM: smtpFromSchema.optional(),
  SMTP_EXTRA_HEADER: extraHeaderSchema.optional(),
  // Политика обработки данных (TASK-032): адрес для ссылки у галочки согласия (только https)
  // и обозначение редакции, которое записывается у пользователя при регистрации.
  PRIVACY_POLICY_URL: settingFrom(
    privacyPolicyUrlSchema,
    'ожидается адрес https://..., без логина и пароля',
  ).optional(),
  PRIVACY_POLICY_VERSION: settingFrom(
    privacyPolicyVersionSchema,
    'ожидается одна строка до 100 символов, например дата редакции',
  ).optional(),
});

// Настройки кабинета для входа (TASK-019).
export type CabinetSettings = {
  // Адрес кабинета для ссылок в письмах, без / на конце.
  url: string;
  // Точный список значений заголовка Origin, с которых принимаются изменяющие запросы (ТЗ 11).
  origins: string[];
  serviceName: string;
  // Сколько писем сервер отправляет всего за час и за сутки, сверх этого письма не уходят.
  mailLimits: MailLimits;
  // Политика обработки данных (TASK-032). Нет поля: настройка не задана.
  privacyPolicyUrl?: string;
  privacyPolicyVersion?: string;
};

export type MailLimits = { hourly: number; daily: number };

// Настройки ботов клиента (TASK-024).
export type BotsSettings = {
  // Ключ шифрования токенов ботов в базе.
  encryptionKey: Secret;
  // Публичный адрес сервера без / на конце: из него собирается адрес вебхука бота.
  publicUrl: string;
};

// Отправка писем по SMTP (TASK-030).
export type MailSettings = {
  host: string;
  // 465: неявный TLS, любой другой: обязательный STARTTLS (smtp-mailer.ts).
  port: number;
  user: string;
  password: Secret;
  // Адрес отправителя; имя отправителя: SERVICE_NAME.
  from: string;
  fromName: string;
  // Дополнительный заголовок каждого письма, например настройки сервиса писем.
  extraHeader?: { name: string; value: string };
};

export type Config = {
  // NODE_ENV=production: боевой сервер (TASK-026). Тогда обязательны настройки из
  // requiredInProduction, а сервер сам раздаёт собранный кабинет.
  production: boolean;
  host: string;
  port: number;
  logLevel: LogLevel;
  // Пустой список: заголовкам X-Forwarded-* не доверяем.
  trustProxy: string[];
  // Нет поля: DATABASE_URL не задан, сервер работает без базы.
  database?: DatabaseSettings;
  // Нет поля: CABINET_URL не задан, маршруты кабинета (/api) не подключаются.
  cabinet?: CabinetSettings;
  // Подключать маршрут разработки GET /api/dev/letters. Всегда false при NODE_ENV=production.
  devLetters: boolean;
  // Нет поля: не заданы ключ шифрования или публичный адрес, боты выключены,
  // причина в botsDisabledReason. Сервер при этом работает (критерий TASK-024).
  bots?: BotsSettings;
  botsDisabledReason?: string;
  // Нет поля: настройки SMTP не заданы, письма уходят в заглушку в памяти.
  mail?: MailSettings;
};

// Отдельный класс ошибки: по нему server.ts отличает неверные настройки от прочих сбоев.
export class ConfigError extends Error {
  override name = 'ConfigError';
}

// Строка `PORT=` в .env даёт пустое значение, а не отсутствие переменной.
// Убираем пустые значения, чтобы для них сработали значения по умолчанию.
function withoutEmptyValues(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
}

// Читает и проверяет настройки. env передаётся параметром, а не берётся
// из process.env внутри: так функцию легко проверить в тесте.
export function loadConfig(env: Record<string, string | undefined>): Config {
  const result = envSchema.safeParse(withoutEmptyValues(env));

  if (!result.success) {
    const problems = result.error.issues.map(
      (issue) => `  ${issue.path.join('.')}: ${issue.message}`,
    );
    throw new ConfigError(`Неверные настройки сервера:\n${problems.join('\n')}`);
  }
  const production = result.data.NODE_ENV === 'production';
  if (production) {
    const problems = productionProblems(result.data);
    if (problems.length > 0) {
      throw new ConfigError(`Неверные настройки сервера:\n${problems.join('\n')}`);
    }
  }
  // Маршруты кабинета без базы отвечали бы 500 на каждый запрос: такое сочетание
  // скорее опечатка в .env, чем намерение. Лучше не запуститься и сказать об этом.
  if (result.data.CABINET_URL !== undefined && result.data.DATABASE_URL === undefined) {
    throw new ConfigError(
      'Неверные настройки сервера:\n  CABINET_URL: задан без DATABASE_URL, маршрутам кабинета нужна база',
    );
  }

  const config: Config = {
    production,
    host: result.data.HOST,
    port: result.data.PORT,
    logLevel: result.data.LOG_LEVEL,
    trustProxy: result.data.TRUST_PROXY,
    // Почему проверка здесь: письма в заглушке содержат ссылки с токенами входа.
    // На боевом сервере маршрут не подключается, даже если DEV_LETTERS=true забыли убрать.
    devLetters: result.data.DEV_LETTERS === 'true' && result.data.NODE_ENV !== 'production',
  };
  if (result.data.DATABASE_URL !== undefined) {
    config.database = result.data.DATABASE_URL;
  }
  Object.assign(config, botsSettings(result.data.BOT_TOKEN_ENCRYPTION_KEY, result.data.PUBLIC_URL));
  const mail = mailSettings(result.data);
  if (mail !== undefined) {
    config.mail = mail;
  }
  const cabinetUrl = result.data.CABINET_URL;
  if (cabinetUrl !== undefined) {
    config.cabinet = {
      url: cabinetUrl,
      origins: result.data.CABINET_ORIGINS ?? [cabinetUrl],
      serviceName: result.data.SERVICE_NAME,
      mailLimits: { hourly: result.data.MAIL_HOURLY_LIMIT, daily: result.data.MAIL_DAILY_LIMIT },
      ...privacyPolicySettings(result.data),
    };
  }
  return config;
}

// Поля политики только заданные: так незаданная настройка не превращается в undefined-поле.
function privacyPolicySettings(
  data: ParsedEnv,
): Pick<CabinetSettings, 'privacyPolicyUrl' | 'privacyPolicyVersion'> {
  return {
    ...(data.PRIVACY_POLICY_URL !== undefined ? { privacyPolicyUrl: data.PRIVACY_POLICY_URL } : {}),
    ...(data.PRIVACY_POLICY_VERSION !== undefined
      ? { privacyPolicyVersion: data.PRIVACY_POLICY_VERSION }
      : {}),
  };
}

// Предупреждение при запуске боевого сервера без настроек политики (TASK-032).
// Почему не ошибка: тексты политики ещё у юриста (docs/legal/README.md), а сервер нужен
// до публикации. Без адреса галочка согласия показывается без ссылки, без редакции
// у пользователя записывается только время согласия. В разработке не предупреждаем.
export function privacyPolicyWarning(
  config: Pick<Config, 'production' | 'cabinet'>,
): string | undefined {
  if (!config.production) {
    return undefined;
  }
  const missing = [
    config.cabinet?.privacyPolicyUrl === undefined ? 'PRIVACY_POLICY_URL' : undefined,
    config.cabinet?.privacyPolicyVersion === undefined ? 'PRIVACY_POLICY_VERSION' : undefined,
  ].filter((name) => name !== undefined);
  if (missing.length === 0) {
    return undefined;
  }
  return (
    `политика обработки данных не задана: не задано ${missing.join(', ')}; ` +
    'галочка согласия при регистрации без ссылки на политику или без записи редакции'
  );
}

// Без этих переменных боевой сервер не запускается (TASK-026). Почему не «работать урезанным»,
// как в разработке: без базы и кабинета сервер отвечал бы 404 на всё, без ключа и адреса
// не работали бы боты, а без TRUST_PROXY все посетители для сервера пришли бы с одного
// адреса прокси и делили бы один предел частоты на всех.
const requiredInProduction = [
  'DATABASE_URL',
  'CABINET_URL',
  'CABINET_ORIGINS',
  'PUBLIC_URL',
  'BOT_TOKEN_ENCRYPTION_KEY',
  'TRUST_PROXY',
] as const;

type ParsedEnv = z.infer<typeof envSchema>;

// Что не так с настройками боевого сервера: строки для текста ошибки, без значений.
function productionProblems(data: ParsedEnv): string[] {
  const missing = requiredInProduction.filter((name) => {
    const value = data[name];
    // TRUST_PROXY уже разобран в список: «,» или пробелы дают пустой список.
    return value === undefined || (Array.isArray(value) && value.length === 0);
  });
  const problems = missing.map((name) => `  ${name}: обязательна при NODE_ENV=production`);
  if (data.CABINET_URL !== undefined && !data.CABINET_URL.startsWith('https://')) {
    problems.push('  CABINET_URL: при NODE_ENV=production только https');
  }
  return problems;
}

// Только адрес базы из переменной name (TASK-026): для команд create-user (DATABASE_URL,
// роль saas_app) и migrate (MIGRATION_DATABASE_URL, роль-владелец saas_owner).
// Остальные настройки сервера этим командам не нужны.
export function loadDatabaseSettings(
  env: Record<string, string | undefined>,
  name: 'DATABASE_URL' | 'MIGRATION_DATABASE_URL',
): DatabaseSettings {
  const result = databaseUrlSchema.safeParse(withoutEmptyValues(env)[name]);
  if (!result.success) {
    const problem = result.error.issues[0]?.message ?? 'неверный адрес';
    throw new ConfigError(`Неверные настройки:\n  ${name}: ${problem}`);
  }
  if (result.data === undefined) {
    throw new ConfigError(`Неверные настройки:\n  ${name}: не задана`);
  }
  return result.data;
}

// Без этих переменных письма по SMTP не отправить. SMTP_EXTRA_HEADER необязательна.
export const requiredMailSettings = [
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASSWORD',
  'SMTP_FROM',
] as const;

// Настройки писем: заданы все обязательные или ни одной (TASK-030). Частичный набор скорее
// опечатка в .env: сервер с ним молча слал бы письма в заглушку, поэтому лучше не запуститься.
// В тексте ошибки только имена переменных, без значений.
function mailSettings(data: ParsedEnv): MailSettings | undefined {
  const allNames = [...requiredMailSettings, 'SMTP_EXTRA_HEADER'] as const;
  if (allNames.every((name) => data[name] === undefined)) {
    return undefined;
  }
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM } = data;
  if (
    SMTP_HOST === undefined ||
    SMTP_PORT === undefined ||
    SMTP_USER === undefined ||
    SMTP_PASSWORD === undefined ||
    SMTP_FROM === undefined
  ) {
    const missing = requiredMailSettings.filter((name) => data[name] === undefined);
    throw new ConfigError(
      `Неверные настройки сервера:\n  SMTP: настройки писем заданы не все, не задано ${missing.join(', ')}`,
    );
  }
  const settings: MailSettings = {
    host: SMTP_HOST,
    port: SMTP_PORT,
    user: SMTP_USER,
    password: SMTP_PASSWORD,
    from: SMTP_FROM,
    fromName: data.SERVICE_NAME,
  };
  if (data.SMTP_EXTRA_HEADER !== undefined) {
    settings.extraHeader = data.SMTP_EXTRA_HEADER;
  }
  return settings;
}

// Боты включены, только если заданы и ключ, и адрес. Иначе причина для журнала и ответа
// кабинету: какие переменные не заданы (без значений).
function botsSettings(
  encryptionKey: Secret | undefined,
  publicUrl: string | undefined,
): Pick<Config, 'bots' | 'botsDisabledReason'> {
  if (encryptionKey !== undefined && publicUrl !== undefined) {
    return { bots: { encryptionKey, publicUrl } };
  }
  const missing = [
    encryptionKey === undefined ? 'BOT_TOKEN_ENCRYPTION_KEY' : undefined,
    publicUrl === undefined ? 'PUBLIC_URL' : undefined,
  ].filter((name) => name !== undefined);
  return { botsDisabledReason: `подключение ботов выключено: не задано ${missing.join(', ')}` };
}
