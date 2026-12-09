import nodemailer, { type SendMailOptions, type SMTPTransportOptions } from 'nodemailer';
import type { MailSettings } from '../../config.ts';
import type { Letter, Mailer } from './mailer.ts';

// Отправка писем по SMTP (TASK-030) через библиотеку nodemailer. Сервис писем выбирается
// переменными окружения (SMTP_*), код от него не зависит. Сейчас это Unisender Go
// (docs/research/email-service.md).

// Пределы времени. Почему такие: письмо одно и короткое, нормальная отправка занимает
// доли секунды; без пределов nodemailer ждал бы соединения до 2 минут, а тишины до 10 минут.
const CONNECTION_TIMEOUT_MS = 10_000;
const GREETING_TIMEOUT_MS = 10_000;
const SOCKET_TIMEOUT_MS = 20_000;
const DNS_TIMEOUT_MS = 10_000;
// Общий предел на одно письмо, от соединения до ответа сервера.
const SEND_TIMEOUT_MS = 30_000;

// Порт неявного TLS (соединение шифруется сразу). На остальных портах шифрование включается
// командой STARTTLS, и она обязательна: без неё письмо не отправляется.
const IMPLICIT_TLS_PORT = 465;

// Настройки соединения nodemailer.
export function smtpTransportOptions(settings: MailSettings): SMTPTransportOptions {
  const implicitTls = settings.port === IMPLICIT_TLS_PORT;
  return {
    host: settings.host,
    port: settings.port,
    secure: implicitTls,
    // Без шифрования не отправляем: сервер, не предложивший STARTTLS, получает отказ
    // до передачи логина и письма.
    requireTLS: !implicitTls,
    // Проверка сертификата сервера включена явно, TLS не ниже 1.2 (так советует Unisender Go).
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    auth: { user: settings.user, pass: settings.password.reveal() },
    connectionTimeout: CONNECTION_TIMEOUT_MS,
    greetingTimeout: GREETING_TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
    dnsTimeout: DNS_TIMEOUT_MS,
    // Журнал nodemailer выключен: в нём были бы адреса, текст письма и ссылки с токенами.
    logger: false,
    debug: false,
    // Письма только из строк: чтение файлов и адресов по ссылкам в содержимом запрещено.
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

// Что от nodemailer нужно этому классу: отправить одно письмо. Тесты подставляют сюда
// транспорт, который собирает письмо, но никуда его не шлёт.
export type LetterTransport = {
  sendMail(options: SendMailOptions): Promise<unknown>;
};

export type SmtpMailerOptions = {
  transport?: LetterTransport;
  timeoutMs?: number;
};

export class SmtpMailer implements Mailer {
  readonly #settings: MailSettings;
  readonly #transport: LetterTransport;
  readonly #timeoutMs: number;

  constructor(settings: MailSettings, options: SmtpMailerOptions = {}) {
    this.#settings = settings;
    this.#transport =
      options.transport ?? nodemailer.createTransport(smtpTransportOptions(settings));
    this.#timeoutMs = options.timeoutMs ?? SEND_TIMEOUT_MS;
  }

  async send(letter: Letter): Promise<void> {
    // Перевод строки в адресе или теме мог бы добавить свой заголовок письма (например Bcc).
    // nodemailer и сам кодирует тему, но письмо с таким адресом или темой ошибочно в любом
    // случае: отказываемся отправлять. В тексте ошибки нет ни адреса, ни темы.
    if (/[\r\n]/.test(letter.to) || /[\r\n]/.test(letter.subject)) {
      throw new Error('перевод строки в адресе или теме письма');
    }
    const extra = this.#settings.extraHeader;
    await this.#transport.sendMail({
      from: { name: this.#settings.fromName, address: this.#settings.from },
      to: letter.to,
      subject: letter.subject,
      text: letter.text,
      // base64, а не quoted-printable: длинная ссылка с токеном не разбивается мягкими
      // переносами строк, и письмо одинаково при любом тексте.
      textEncoding: 'base64',
      // prepared: значение идёт в письмо как есть. Иначе nodemailer закодировал бы JSON
      // по RFC 2047, и сервис писем его не прочитал бы. Безопасно: config.ts пропускает
      // только видимые символы ASCII без переводов строки и не длиннее строки письма.
      ...(extra !== undefined
        ? { headers: { [extra.name]: { prepared: true, value: extra.value } } }
        : {}),
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
  }
}
