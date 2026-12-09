import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import { afterEach, describe, expect, it } from 'vitest';
import type { MailSettings } from '../src/config.ts';
import { mailErrorSummary } from '../src/modules/auth/mailer.ts';
import { SmtpMailer, smtpTransportOptions } from '../src/modules/auth/smtp-mailer.ts';
import { Secret } from '../src/secret.ts';

// TASK-030: отправка писем по SMTP через nodemailer. Настоящего SMTP-сервера нет:
// содержимое письма проверяется транспортом nodemailer «в поток» (собирает письмо целиком,
// но никуда не шлёт), соединение, шифрование и предел времени: заглушкой SMTP-сервера на net.

const PASSWORD = 'smtp-key-very-secret-123';

function settings(change: Partial<MailSettings> = {}): MailSettings {
  return {
    host: 'smtp.example.test',
    port: 465,
    user: '123456',
    password: new Secret(PASSWORD),
    from: 'noreply@example.test',
    fromName: 'Мой сервис «Тест»',
    ...change,
  };
}

const letter = {
  to: 'user@example.test',
  subject: 'Мой сервис: подтвердите почту',
  text: 'Здравствуйте!\n\nСсылка: https://app.example.test/verify-email#token=abc_DEF-123',
};

// Транспорт «в поток»: письмо собирается nodemailer так же, как для SMTP, и сохраняется
// здесь текстом. Так проверяются настоящие заголовки и кодировка без сети.
function streamTransport() {
  const sent: string[] = [];
  const stream = nodemailer.createTransport({ streamTransport: true, buffer: true });
  return {
    sent,
    async sendMail(options: SendMailOptions) {
      const info = await stream.sendMail(options);
      sent.push(info.message.toString());
      return info;
    },
  };
}

// Заголовки письма (до первой пустой строки), с развёрнутыми переносами длинных строк.
function headersOf(raw: string): string {
  return (raw.split('\r\n\r\n')[0] ?? '').replace(/\r\n[ \t]+/g, ' ');
}

function headerValue(raw: string, name: string): string {
  const line = headersOf(raw)
    .split('\r\n')
    .find((item) => item.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return line?.slice(name.length + 1).trim() ?? '';
}

// Раскодировать слова вида =?UTF-8?B?...?= и =?UTF-8?Q?...?= (RFC 2047) в строку.
function decodeWords(value: string): string {
  const pattern = /=\?UTF-8\?([BQ])\?([^?]*)\?=(?:\s+(?==\?))?/gi;
  return value.replace(pattern, (_all, kind: string, data: string) => {
    if (kind.toUpperCase() === 'B') {
      return Buffer.from(data, 'base64').toString('utf8');
    }
    const bytes = data
      .replace(/_/g, ' ')
      .replace(/=([0-9A-F]{2})/gi, (_hex, code: string) => String.fromCharCode(parseInt(code, 16)));
    return Buffer.from(bytes, 'latin1').toString('utf8');
  });
}

function bodyOf(raw: string): string {
  const body = raw.split('\r\n\r\n').slice(1).join('\r\n\r\n');
  return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
}

describe('smtpTransportOptions', () => {
  it('порт 465: неявный TLS с проверкой сертификата', () => {
    const options = smtpTransportOptions(settings({ port: 465 }));

    expect(options).toMatchObject({ host: 'smtp.example.test', port: 465, secure: true });
    expect(options.tls?.rejectUnauthorized).toBe(true);
    expect(options.tls?.minVersion).toBe('TLSv1.2');
  });

  it.each([587, 25, 2525])('порт %i: обязательный STARTTLS с проверкой сертификата', (port) => {
    const options = smtpTransportOptions(settings({ port }));

    expect(options).toMatchObject({ port, secure: false, requireTLS: true });
    expect(options.ignoreTLS).not.toBe(true);
    expect(options.opportunisticTLS).not.toBe(true);
    expect(options.tls?.rejectUnauthorized).toBe(true);
  });

  it('логин и пароль из настроек, пределы времени заданы, подробный журнал выключен', () => {
    const options = smtpTransportOptions(settings());

    expect(options.auth).toEqual({ user: '123456', pass: PASSWORD });
    for (const timeout of [
      options.connectionTimeout,
      options.greetingTimeout,
      options.socketTimeout,
      options.dnsTimeout,
    ]) {
      expect(timeout).toBeGreaterThan(0);
      expect(timeout).toBeLessThanOrEqual(30_000);
    }
    expect(options.logger).toBe(false);
    expect(options.debug).toBe(false);
    expect(options.disableFileAccess).toBe(true);
    expect(options.disableUrlAccess).toBe(true);
  });
});

describe('SmtpMailer: содержимое письма', () => {
  it('от кого, кому, тема и текст в UTF-8; кириллица в имени отправителя и теме', async () => {
    const transport = streamTransport();
    const mailer = new SmtpMailer(settings(), { transport });

    await mailer.send(letter);

    const raw = transport.sent[0] ?? '';
    // Заголовки только ASCII: кириллица закодирована по RFC 2047.
    expect(headersOf(raw)).toMatch(/^[\x20-\x7e\r\n\t]*$/);
    expect(decodeWords(headerValue(raw, 'From'))).toBe('Мой сервис «Тест» <noreply@example.test>');
    expect(headerValue(raw, 'To')).toBe('user@example.test');
    expect(decodeWords(headerValue(raw, 'Subject'))).toBe(letter.subject);
    expect(headerValue(raw, 'Content-Type')).toMatch(/^text\/plain; charset=utf-8$/i);
    expect(bodyOf(raw).replace(/\r\n/g, '\n')).toBe(letter.text);
  });

  it('дополнительный заголовок из настроек попадает в письмо как есть', async () => {
    const transport = streamTransport();
    const extraHeader = { name: 'X-Service-Options', value: '{"track_links":0,"track_read":0}' };
    const mailer = new SmtpMailer(settings({ extraHeader }), { transport });

    await mailer.send(letter);

    expect(headerValue(transport.sent[0] ?? '', 'X-Service-Options')).toBe(extraHeader.value);
  });

  it('без настройки дополнительного заголовка лишних X-заголовков нет', async () => {
    const transport = streamTransport();
    const mailer = new SmtpMailer(settings(), { transport });

    await mailer.send(letter);

    expect(headersOf(transport.sent[0] ?? '')).not.toMatch(/^X-Service/im);
  });

  it.each([
    ['перевод строки в адресе', { to: 'user@example.test\r\nBcc: evil@example.test' }],
    ['перевод строки в теме', { subject: 'Тема\r\nBcc: evil@example.test' }],
    ['одиночный \\n в теме', { subject: 'Тема\nBcc: evil@example.test' }],
    ['одиночный \\r в адресе', { to: 'user@example.test\rBcc: evil@example.test' }],
  ])('%s: письмо не отправляется, свой заголовок не подставить', async (_name, change) => {
    const transport = streamTransport();
    const mailer = new SmtpMailer(settings(), { transport });

    await expect(mailer.send({ ...letter, ...change })).rejects.toThrow();

    expect(transport.sent).toHaveLength(0);
  });

  it('ошибка о переводе строки не содержит адреса и темы', async () => {
    const mailer = new SmtpMailer(settings(), { transport: streamTransport() });

    const error: unknown = await mailer
      .send({ ...letter, to: 'user@example.test\r\nBcc: evil@example.test' })
      .catch((caught: unknown) => caught);

    expect(String(error)).not.toContain('example.test');
  });
});

// Заглушка SMTP-сервера. Что отвечает на соединение, задаёт тест; всё, что прислал клиент,
// копится в received.
type FakeServer = { port: number; received: () => string; close: () => Promise<void> };

let servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  servers = [];
});

function fakeSmtpServer(
  onConnect: (socket: Socket, received: string[]) => void,
): Promise<FakeServer> {
  const received: string[] = [];
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on('data', (chunk: Buffer) => received.push(chunk.toString()));
    socket.on('error', () => undefined);
    onConnect(socket, received);
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        received: () => received.join(''),
        close: async () => {
          sockets.forEach((socket) => socket.destroy());
        },
      });
    });
  });
}

// Свободный порт, на котором никто не слушает.
async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe('SmtpMailer: соединение (заглушка SMTP-сервера)', () => {
  it('сервер не предлагает STARTTLS: отказ, логин и письмо открытым текстом не уходят', async () => {
    const server = await fakeSmtpServer((socket) => {
      socket.write('220 fake ESMTP\r\n');
      socket.on('data', (chunk: Buffer) => {
        const command = chunk.toString().toUpperCase();
        if (command.startsWith('EHLO')) {
          socket.write('250-fake\r\n250 AUTH PLAIN LOGIN\r\n');
        } else if (command.startsWith('QUIT')) {
          socket.end('221 bye\r\n');
        } else {
          socket.write('250 ok\r\n');
        }
      });
    });
    const mailer = new SmtpMailer(settings({ host: '127.0.0.1', port: server.port }));

    await expect(mailer.send(letter)).rejects.toThrow();

    const received = server.received();
    expect(received).toMatch(/EHLO/i);
    expect(received).not.toMatch(/AUTH|MAIL FROM|RCPT TO/i);
    expect(received).not.toContain(Buffer.from(PASSWORD).toString('base64'));
    expect(received).not.toContain(PASSWORD);
    await server.close();
  });

  it('сервер молчит: отправка обрывается по пределу времени', async () => {
    const server = await fakeSmtpServer(() => undefined);
    const mailer = new SmtpMailer(settings({ host: '127.0.0.1', port: server.port }), {
      timeoutMs: 300,
    });
    const started = performance.now();

    const error: unknown = await mailer.send(letter).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(mailErrorSummary(error)).toEqual({ code: 'EABORT' });
    await server.close();
  });

  it('никто не слушает порт: отказ с кодом ошибки', async () => {
    const port = await closedPort();
    const mailer = new SmtpMailer(settings({ host: '127.0.0.1', port }));

    const error: unknown = await mailer.send(letter).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(mailErrorSummary(error).code).toMatch(/^E[A-Z]+$/);
  });
});

describe('mailErrorSummary: что из ошибки можно записать в журнал', () => {
  it('только код и числовой код ответа сервера, без текста ответа и адресов', () => {
    const error = Object.assign(new Error('550 user@example.test: no such user'), {
      code: 'EENVELOPE',
      responseCode: 550,
      response: '550 5.1.1 <user@example.test>: no such user',
      command: 'RCPT TO',
    });

    const summary = mailErrorSummary(error);

    expect(summary).toEqual({ code: 'EENVELOPE', responseCode: 550 });
    expect(JSON.stringify(summary)).not.toContain('example.test');
  });

  it('код необычного вида не берётся: в нём может оказаться что угодно', () => {
    const error = Object.assign(new Error('x'), { code: 'user@example.test', responseCode: '550' });

    expect(mailErrorSummary(error)).toEqual({});
  });

  it('не ошибка: пустая сводка', () => {
    expect(mailErrorSummary('строка')).toEqual({});
    expect(mailErrorSummary(null)).toEqual({});
  });
});
