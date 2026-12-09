import { requiredMailSettings, type Config } from '../../config.ts';
import { MemoryMailer, type Mailer } from './mailer.ts';
import { SmtpMailer } from './smtp-mailer.ts';

// Какая отправка писем работает на этом сервере (TASK-030).
// Настройки SMTP заданы: письма уходят по SMTP. Не заданы: заглушка в памяти, как в разработке.
// На боевом сервере заглушка значит, что регистрация не завершится: server.ts пишет
// предупреждение при запуске, но запускается (до подключения писем сервер нужен для входа
// пользователей, заведённых командой create-user).
export type ChosenMailer = {
  mailer: Mailer;
  // Задан: страница разработки «последние письма» показывает письма этой заглушки.
  devLetters?: MemoryMailer;
  warning?: string;
};

export function chooseMailer(
  config: Pick<Config, 'mail' | 'devLetters' | 'production'>,
): ChosenMailer {
  if (config.mail !== undefined) {
    // Страницы последних писем при SMTP нет: письма уходят на почту и в памяти не хранятся.
    return { mailer: new SmtpMailer(config.mail) };
  }
  const mailer = new MemoryMailer();
  const chosen: ChosenMailer = { mailer };
  if (config.devLetters) {
    chosen.devLetters = mailer;
  }
  if (config.production) {
    chosen.warning =
      'письма не отправляются (подтверждение почты, сброс пароля): ' +
      `не заданы ${requiredMailSettings.join(', ')}, инструкция в docs/deploy.md`;
  }
  return chosen;
}
