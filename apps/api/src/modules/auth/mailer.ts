// Отправка писем. Реализации: SmtpMailer (smtp-mailer.ts, TASK-030) и заглушка MemoryMailer
// ниже; какая работает, решает настройка (choose-mailer.ts).

export type Letter = { to: string; subject: string; text: string };

export interface Mailer {
  send(letter: Letter): Promise<void>;
}

// Сколько последних писем хранит заглушка. Почему предел: на сервере заглушка живёт
// всё время работы процесса, и без предела память росла бы с каждой регистрацией.
const MAX_STORED_LETTERS = 100;

// Заглушка для разработки и тестов: письмо сохраняется в памяти процесса, тесты читают
// ссылку отсюда. В журнал письмо не пишется: в нём ссылка с одноразовым токеном.
export class MemoryMailer implements Mailer {
  readonly sent: Letter[] = [];

  async send(letter: Letter): Promise<void> {
    this.sent.push(letter);
    if (this.sent.length > MAX_STORED_LETTERS) {
      this.sent.shift();
    }
  }
}

// Что из ошибки отправки можно записать в журнал: код nodemailer (EAUTH, ETIMEDOUT, ...)
// и числовой код ответа SMTP-сервера. Текст ошибки и ответа не берётся: в них бывают адрес
// получателя и куски письма.
export function mailErrorSummary(error: unknown): { code?: string; responseCode?: number } {
  if (typeof error !== 'object' || error === null) {
    return {};
  }
  const summary: { code?: string; responseCode?: number } = {};
  if ('code' in error && typeof error.code === 'string' && /^E[A-Z0-9]{1,30}$/.test(error.code)) {
    summary.code = error.code;
  }
  if ('responseCode' in error && Number.isInteger(error.responseCode)) {
    summary.responseCode = Number(error.responseCode);
  }
  return summary;
}
