import { parseArgs } from 'node:util';
import { z } from 'zod';
import { emailSchema } from '@saas/shared';
import { readNewPasswordHash, type CreateUserIo } from './create-user-command.ts';
import type { AccountOfUser } from './modules/accounts/accounts.ts';
import {
  addMemberToAccount,
  isEmailRegistered,
  listAccountsOwnedBy,
  type AddMemberResult,
} from './modules/accounts/members.ts';

// Команда «добавить сотрудника в аккаунт» (TASK-029), без подключения к базе: базу подключает
// точка входа add-member.ts, тест подставляет свою (PGlite).
// Аккаунт ищется по почте владельца. Роль сотрудника всегда member: аргумента роли нет.
// Пароль нового сотрудника задаётся так же, как в create-user (не из аргументов).

export type AddMemberIo = CreateUserIo;

const USAGE =
  'Как запустить: npm run add-member --workspace @saas/api -- --owner почта@владельца --email почта@сотрудника\n' +
  'Если у владельца несколько аккаунтов, добавьте --account номер-аккаунта.\n' +
  'Пароль нового сотрудника: в переменной CREATE_USER_PASSWORD или строкой на стандартный ввод.';

type Arguments = { owner: string; email: string; account: string | undefined };

// Разбор аргументов. Текст ошибки parseArgs не печатается: в нём повторяется аргумент,
// а им мог оказаться пароль, написанный по ошибке в командной строке.
function readArguments(argv: string[]): Arguments | undefined {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        owner: { type: 'string' },
        email: { type: 'string' },
        account: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.owner === undefined || values.email === undefined) {
      return undefined;
    }
    return { owner: values.owner, email: values.email, account: values.account };
  } catch {
    return undefined;
  }
}

const accountIdSchema = z.uuid();

// Название в кавычках JSON: служебные символы (например переход цвета терминала \u001b)
// печатаются как текст и не срабатывают у оператора. Название задаёт клиент.
function describeAccounts(accounts: AccountOfUser[]): string {
  return accounts
    .map((account) => `  ${account.accountId}  ${JSON.stringify(account.name)}`)
    .join('\n');
}

// Выбор аккаунта владельца. Несколько аккаунтов без --account: ошибка со списком,
// команда не угадывает. Возвращает номер аккаунта или undefined (сообщение напечатано).
function chooseAccount(
  io: AddMemberIo,
  ownerEmail: string,
  owned: AccountOfUser[],
  requested: string | undefined,
): string | undefined {
  if (requested === undefined) {
    if (owned.length === 1) {
      return owned[0]?.accountId;
    }
    io.print(
      `У ${ownerEmail} несколько аккаунтов. Выберите один и добавьте --account номер:\n` +
        describeAccounts(owned),
    );
    return undefined;
  }
  const parsed = accountIdSchema.safeParse(requested);
  // Номера в базе в нижнем регистре, на входе может быть любой.
  const wanted = parsed.success ? parsed.data.toLowerCase() : undefined;
  const found = owned.find((account) => account.accountId === wanted);
  if (found === undefined) {
    io.print(
      `${ownerEmail} не владелец аккаунта с таким номером. Его аккаунты:\n` +
        describeAccounts(owned),
    );
    return undefined;
  }
  return found.accountId;
}

// Код выхода: 0 добавлен или уже состоит, 1 не добавлен (неверные данные, нет владельца,
// нужно выбрать аккаунт), 2 неверный запуск.
export async function runAddMember(io: AddMemberIo): Promise<number> {
  const args = readArguments(io.argv);
  if (args === undefined) {
    io.print(`Неверные аргументы. ${USAGE}`);
    return 2;
  }
  const ownerEmail = emailSchema.safeParse(args.owner);
  if (!ownerEmail.success) {
    io.print('Неверный адрес почты владельца.');
    return 1;
  }
  const email = emailSchema.safeParse(args.email);
  if (!email.success) {
    io.print('Неверный адрес почты сотрудника.');
    return 1;
  }

  const owned = await listAccountsOwnedBy(ownerEmail.data);
  if (owned === undefined) {
    io.print(`Пользователя с почтой ${ownerEmail.data} нет.`);
    return 1;
  }
  if (owned.length === 0) {
    io.print(`${ownerEmail.data} не владелец ни одного аккаунта.`);
    return 1;
  }
  const accountId = chooseAccount(io, ownerEmail.data, owned, args.account);
  if (accountId === undefined) {
    return 1;
  }

  // Пароль спрашиваем только у нового пользователя: пароль существующего не меняется.
  let newPasswordHash: string | undefined;
  if (!(await isEmailRegistered(email.data))) {
    newPasswordHash = await readNewPasswordHash(io);
    if (newPasswordHash === undefined) {
      return 1;
    }
  }

  const result = await addMemberToAccount({ accountId, email: email.data, newPasswordHash });
  return printResult(io, result, email.data, accountId);
}

function printResult(
  io: AddMemberIo,
  result: AddMemberResult,
  email: string,
  accountId: string,
): number {
  if (result.kind === 'no-user') {
    // Пользователя удалили или создали другим путём, пока шла команда.
    io.print(`Сотрудник ${email} не добавлен: пользователь изменился во время команды. Повторите.`);
    return 1;
  }
  if (result.kind === 'not-verified') {
    io.print(
      `Сотрудник ${email} не добавлен: почта не подтверждена (регистрировался на сайте ` +
        'без подтверждения), войти он не сможет. Ничего не менялось. Подтвердить почту можно ' +
        'будет, когда подключат письма; пока добавьте сотрудника с другой почтой ' +
        '(раздел 9 docs/deploy.md).',
    );
    return 1;
  }
  if (result.kind === 'already-member') {
    io.print(
      `${email} уже состоит в аккаунте ${accountId} (роль ${result.role}). Ничего не менялось.`,
    );
    return 0;
  }
  const created = result.userCreated
    ? 'Создан пользователь, почта подтверждена, можно входить в кабинет.'
    : 'Пароль прежний.';
  io.print(`Сотрудник ${email} добавлен в аккаунт ${accountId} (роль member). ${created}`);
  return 0;
}
