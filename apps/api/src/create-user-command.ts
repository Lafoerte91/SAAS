import { parseArgs } from 'node:util';
import { emailSchema, newPasswordSchema } from '@saas/shared';
import { createVerifiedUser } from './modules/accounts/verified-user.ts';
import { hashPassword } from './modules/auth/password.ts';

// Команда «создать пользователя» (TASK-026), без подключения к базе: базу подключает
// точка входа create-user.ts, тест подставляет свою (PGlite).
//
// Пароль только из переменной CREATE_USER_PASSWORD или из стандартного ввода.
// Почему не из аргументов: аргументы команды видны всем пользователям сервера (ps)
// и остаются в истории команд терминала.

export type CreateUserIo = {
  // Аргументы после имени команды: ['--email', 'owner@example.ru'].
  argv: string[];
  env: Record<string, string | undefined>;
  // Первая строка стандартного ввода (без перевода строки).
  readPasswordLine: () => Promise<string>;
  // Строка для человека. Пароль сюда не попадает никогда.
  print: (line: string) => void;
};

const USAGE =
  'Как запустить: npm run create-user --workspace @saas/api -- --email адрес@почты\n' +
  'Пароль: в переменной CREATE_USER_PASSWORD или строкой на стандартный ввод (не в аргументах).';

// Разбор аргументов. Текст ошибки parseArgs не печатается: в нём повторяется аргумент,
// а им мог оказаться пароль, написанный по ошибке в командной строке.
function readEmailArgument(argv: string[]): string | undefined {
  try {
    const { values } = parseArgs({
      args: argv,
      options: { email: { type: 'string' } },
      strict: true,
      allowPositionals: false,
    });
    return values.email;
  } catch {
    return undefined;
  }
}

// Код выхода: 0 создан, 1 не создан (почта занята или неверные данные), 2 неверный запуск.
export async function runCreateUser(io: CreateUserIo): Promise<number> {
  const rawEmail = readEmailArgument(io.argv);
  if (rawEmail === undefined) {
    io.print(`Неверные аргументы. ${USAGE}`);
    return 2;
  }
  const email = emailSchema.safeParse(rawEmail);
  if (!email.success) {
    io.print('Неверный адрес почты.');
    return 1;
  }

  const passwordHash = await readNewPasswordHash(io);
  if (passwordHash === undefined) {
    return 1;
  }

  const result = await createVerifiedUser({ email: email.data, passwordHash });
  if (!result.created) {
    io.print(`Пользователь с почтой ${email.data} уже есть. Новый не создан.`);
    return 1;
  }
  io.print(`Пользователь создан: ${email.data}. Почта подтверждена, можно входить в кабинет.`);
  return 0;
}

// Пароль нового пользователя: из CREATE_USER_PASSWORD или со стандартного ввода, проверка
// той же схемой, что при регистрации. Возвращает хеш; пароль не подходит — undefined
// (сообщение уже напечатано). Общая для create-user и add-member (TASK-029).
export async function readNewPasswordHash(io: CreateUserIo): Promise<string | undefined> {
  const fromEnv = io.env['CREATE_USER_PASSWORD'];
  const rawPassword = fromEnv !== undefined && fromEnv !== '' ? fromEnv : await askPassword(io);
  const password = newPasswordSchema.safeParse(rawPassword);
  if (!password.success) {
    io.print('Пароль не подходит: нужно от 10 до 256 символов.');
    return undefined;
  }
  return hashPassword(password.data);
}

async function askPassword(io: CreateUserIo): Promise<string> {
  io.print('Введите пароль (не меньше 10 символов) и нажмите Enter:');
  return io.readPasswordLine();
}
