import type { Letter } from './mailer.ts';

// Тексты писем входа. Адрес кабинета и название сервиса берутся из настроек
// (CABINET_URL, SERVICE_NAME).
//
// Токен стоит после # (фрагмент адреса), а не после ?. Почему: фрагмент браузер не отправляет
// на сервер вовсе, поэтому токен не попадёт ни в журнал веб-сервера, отдающего кабинет,
// ни в заголовок Referer. Страница кабинета (TASK-020) читает его из location.hash
// и отправляет в теле POST-запроса.

export type LetterSettings = { url: string; serviceName: string };

export function verifyEmailLetter(settings: LetterSettings, to: string, token: string): Letter {
  return {
    to,
    subject: `${settings.serviceName}: подтвердите почту`,
    text:
      `Здравствуйте!\n\n` +
      `Чтобы закончить регистрацию в сервисе «${settings.serviceName}», откройте ссылку ` +
      `(она действует 24 часа):\n${settings.url}/verify-email#token=${token}\n\n` +
      `Если вы не регистрировались, просто удалите это письмо.`,
  };
}

export function resetPasswordLetter(settings: LetterSettings, to: string, token: string): Letter {
  return {
    to,
    subject: `${settings.serviceName}: новый пароль`,
    text:
      `Здравствуйте!\n\n` +
      `Чтобы задать новый пароль, откройте ссылку (она действует 1 час):\n` +
      `${settings.url}/reset-password#token=${token}\n\n` +
      `Если вы не просили сменить пароль, просто удалите это письмо: пароль останется прежним.`,
  };
}

// Регистрация на почту, которая уже есть (требование 3 docs/security/TASK-014.md):
// ответ на сайте тот же, что при новой регистрации, а владелец почты узнаёт о попытке.
export function registrationAttemptLetter(settings: LetterSettings, to: string): Letter {
  return {
    to,
    subject: `${settings.serviceName}: попытка регистрации`,
    text:
      `Здравствуйте!\n\n` +
      `Кто-то пытался зарегистрироваться в сервисе «${settings.serviceName}» с этой почтой, ` +
      `но она уже зарегистрирована.\n\n` +
      `Если это были вы, войдите: ${settings.url}/login\n` +
      `Если забыли пароль, восстановите его: ${settings.url}/forgot-password\n\n` +
      `Если это были не вы, ничего делать не нужно.`,
  };
}
