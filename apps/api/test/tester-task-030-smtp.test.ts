import { execFile } from 'node:child_process';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import { fileURLToPath } from 'node:url';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { MailSettings } from '../src/config.ts';
import { buildApp } from '../src/app.ts';
import { mailErrorSummary, type Letter, type Mailer } from '../src/modules/auth/mailer.ts';
import {
  SmtpMailer,
  smtpTransportOptions,
  type LetterTransport,
} from '../src/modules/auth/smtp-mailer.ts';
import { Secret } from '../src/secret.ts';
import { captureLogs } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// tester, TASK-030: отправка писем по SMTP сверх тестов developer.
// 1) Содержимое письма: транспорт nodemailer «в поток» (письмо собирается, в сеть не идёт).
// 2) Соединение: заглушка SMTP-сервера на 127.0.0.1 со STARTTLS. Сертификаты ниже —
//    ТОЛЬКО ДЛЯ ТЕСТОВ, выпущены для 127.0.0.1 и нигде больше не используются.
//    Чтобы дойти до команд после TLS (AUTH, MAIL, RCPT, DATA), транспорт собирается
//    из настроек продукта smtpTransportOptions с одним добавлением: этот сертификат
//    указан как доверенный (tls.ca). Без добавления — настоящий SmtpMailer продукта.
// 3) Маршруты регистрации и сброса пароля при падающей и зависшей отправке (PGlite).
// 4) server.ts отдельным процессом с неверными настройками SMTP: до сети дело не доходит.

const PASSWORD = 'smtp-secret-t030-very-secret';
const RECIPIENT = 'person-t030@example.test';

// Самоподписанный сертификат на 10 лет и более для 127.0.0.1 (subjectAltName IP:127.0.0.1).
const TEST_KEY = [
  '-----BEGIN PRIVATE KEY-----',
  'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgUSS48LS51jvLB0Ek',
  '9IqxB0YzOcEP3zCIZqV4jADHgj+hRANCAAStf1Z7U1Cqp2s8e1gAneUnCcwlheFR',
  'QuoBgOo86NLADHYE8gxp2Nh+psN3zTSdzuptv6ZGpVGLcGKIVxThwKXb',
  '-----END PRIVATE KEY-----',
].join('\n');
const TEST_CERT = [
  '-----BEGIN CERTIFICATE-----',
  'MIIBkDCCATagAwIBAgIUSiRB4QsCOvChpEAkHIufHUjQEqEwCgYIKoZIzj0EAwIw',
  'FDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MTIwOTEwMzk0NVoYDzIxMjYxMTE1',
  'MTAzOTQ1WjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwWTATBgcqhkjOPQIBBggqhkjO',
  'PQMBBwNCAAStf1Z7U1Cqp2s8e1gAneUnCcwlheFRQuoBgOo86NLADHYE8gxp2Nh+',
  'psN3zTSdzuptv6ZGpVGLcGKIVxThwKXbo2QwYjAdBgNVHQ4EFgQUK+82IGk+Vk0I',
  '2wX12BqEJ7f3E4EwHwYDVR0jBBgwFoAUK+82IGk+Vk0I2wX12BqEJ7f3E4EwDwYD',
  'VR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMAoGCCqGSM49BAMCA0gAMEUC',
  'IDYlcggXWkPe9ROvEQQfvujXXcOT7G4fYh0uGm0PhxaGAiEAgKXJ+qxaLQ9kObXw',
  'ojQHqL82AmFrOYs2iRQbYGMtdqA=',
  '-----END CERTIFICATE-----',
].join('\n');
// Тот же ключ, сертификат действовал с 2020-01-01 по 2021-01-01 (просрочен).
const EXPIRED_CERT = [
  '-----BEGIN CERTIFICATE-----',
  'MIIBSTCB76ADAgECAgEBMAoGCCqGSM49BAMCMBQxEjAQBgNVBAMMCTEyNy4wLjAu',
  'MTAeFw0yMDAxMDEwMDAwMDBaFw0yMTAxMDEwMDAwMDBaMBQxEjAQBgNVBAMMCTEy',
  'Ny4wLjAuMTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABK1/VntTUKqnazx7WACd',
  '5ScJzCWF4VFC6gGA6jzo0sAMdgTyDGnY2H6mw3fNNJ3O6m2/pkalUYtwYohXFOHA',
  'pdujMjAwMA8GA1UdEQQIMAaHBH8AAAEwHQYDVR0OBBYEFCvvNiBpPlZNCNsF9dga',
  'hCe39xOBMAoGCCqGSM49BAMCA0kAMEYCIQDbUPXNUkC8KFq/3kNjSqcvKEAT8+Eu',
  '2KrOkajVt7WWqAIhANYtCQkWiIWYmoy7rABULgC0l7956sqOwDoGVpRMWLD7',
  '-----END CERTIFICATE-----',
].join('\n');

function settings(change: Partial<MailSettings> = {}): MailSettings {
  return {
    host: '127.0.0.1',
    port: 2525,
    user: 'login-t030',
    password: new Secret(PASSWORD),
    from: 'noreply-t030@example.test',
    fromName: 'Сервис «Тест»',
    ...change,
  };
}

// ---------- содержимое письма ----------

type Captured = { raw: string; envelope: { from: string; to: string[] } };

function streamTransport() {
  const sent: Captured[] = [];
  const stream = nodemailer.createTransport({ streamTransport: true, buffer: true });
  return {
    sent,
    async sendMail(options: SendMailOptions) {
      const info = await stream.sendMail(options);
      const envelope = info.envelope as { from: string; to: string[] };
      sent.push({ raw: info.message.toString(), envelope });
      return info;
    },
  };
}

function headerBlock(raw: string): string {
  return raw.split('\r\n\r\n')[0] ?? '';
}

// Заголовки с развёрнутыми переносами длинных строк, по одному на строку.
function headerLines(raw: string): string[] {
  return headerBlock(raw)
    .replace(/\r\n[ \t]+/g, ' ')
    .split('\r\n');
}

function headerValue(raw: string, name: string): string {
  const line = headerLines(raw).find((item) =>
    item.toLowerCase().startsWith(`${name.toLowerCase()}:`),
  );
  return line?.slice(name.length + 1).trim() ?? '';
}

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

const baseLetter: Letter = {
  to: RECIPIENT,
  subject: 'Сервис: подтвердите почту',
  text: 'Здравствуйте!',
};

async function sendToStream(letter: Letter, change: Partial<MailSettings> = {}) {
  const transport = streamTransport();
  await new SmtpMailer(settings(change), { transport }).send(letter);
  const captured = transport.sent[0];
  if (captured === undefined) {
    throw new Error('письмо не собрано');
  }
  return captured;
}

// Нет заголовка, который мог бы добавить получателя или подменить ответ.
function expectNoInjectedHeaders(raw: string) {
  for (const line of headerLines(raw)) {
    expect(line).not.toMatch(/^(bcc|cc|reply-to|x-evil|to\s*:.*evil)/i);
  }
  expect(raw).not.toMatch(/\r\nBcc:/i);
}

describe('tester-task-030: кириллица и длинные строки', () => {
  it('кириллица и эмодзи в теме и тексте раскодируются обратно без потерь', async () => {
    const letter = {
      to: RECIPIENT,
      subject: 'Ёжик «Тест» — проверка: ёЁ №1 😀',
      text: 'Привет, мир! Ёё «кавычки» — тире.\nВторая строка 😀\n',
    };

    const { raw } = await sendToStream(letter);

    expect(headerBlock(raw)).toMatch(/^[\x20-\x7e\r\n\t]*$/);
    expect(decodeWords(headerValue(raw, 'Subject'))).toBe(letter.subject);
    expect(bodyOf(raw).replace(/\r\n/g, '\n')).toBe(letter.text);
  });

  it('длинная тема (300 символов кириллицы): строки заголовков не длиннее 998, тема цела', async () => {
    const subject = 'Тема '.repeat(60).trim();

    const { raw } = await sendToStream({ ...baseLetter, subject });

    for (const line of headerBlock(raw).split('\r\n')) {
      expect(line.length).toBeLessThanOrEqual(998);
    }
    expect(decodeWords(headerValue(raw, 'Subject'))).toBe(subject);
  });

  it('строка 5000 символов и ссылка с длинным токеном: ссылка цела, строки письма короткие', async () => {
    const token = 'A1b2_C3-d4'.repeat(40);
    const link = `https://app.example.test/reset-password#token=${token}`;
    const text = `${'Длинная строка без переносов. '.repeat(170)}\n\n${link}\n`;

    const { raw } = await sendToStream({ ...baseLetter, text });

    const decoded = bodyOf(raw).replace(/\r\n/g, '\n');
    expect(decoded).toBe(text);
    expect(decoded).toContain(link);
    for (const line of raw.split('\r\n')) {
      expect(line.length).toBeLessThanOrEqual(998);
    }
    expect(headerValue(raw, 'Content-Transfer-Encoding').toLowerCase()).toBe('base64');
  });

  it('текст с точкой в начале строки и «From » не ломается', async () => {
    const text = '.\n..начало\nFrom кого-то\n.\n';

    const { raw } = await sendToStream({ ...baseLetter, text });

    expect(bodyOf(raw).replace(/\r\n/g, '\n')).toBe(text);
  });
});

describe('tester-task-030: подстановка заголовков', () => {
  it.each([
    ['\\r\\n в адресе', { to: `${RECIPIENT}\r\nBcc: evil@example.test` }],
    ['\\n в адресе', { to: `${RECIPIENT}\nBcc: evil@example.test` }],
    ['\\r\\n в конце темы', { subject: 'Тема\r\n' }],
    ['\\r в теме', { subject: 'Тема\rX-Evil: 1' }],
  ])('%s: отказ, письмо не собрано', async (_label, change) => {
    const transport = streamTransport();
    const mailer = new SmtpMailer(settings(), { transport });

    const error: unknown = await mailer
      .send({ ...baseLetter, ...change })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain('evil@example.test');
    expect(String(error)).not.toContain(RECIPIENT);
    expect(transport.sent).toHaveLength(0);
  });

  it.each([
    ['ASCII с \\r\\n', 'Svc\r\nBcc: evil@example.test'],
    ['ASCII с \\n', 'Svc\nBcc: evil@example.test'],
    ['кириллица с \\n', 'Сервис\nBcc: evil@example.test'],
    ['кавычки и угловые скобки', 'Svc "x" <evil@example.test>'],
    ['запятая и адрес', 'Svc, evil@example.test'],
    ['точка с запятой и двоеточие', 'Svc; evil: x'],
  ])(
    'SERVICE_NAME %s в имени отправителя: свой заголовок не подставить, получатель один',
    async (_label, fromName) => {
      const { raw, envelope } = await sendToStream(baseLetter, { fromName });

      expectNoInjectedHeaders(raw);
      expect(envelope.to).toEqual([RECIPIENT]);
      expect(envelope.from).toBe('noreply-t030@example.test');
      // Адрес в From — только настоящий отправитель.
      const from = decodeWords(headerValue(raw, 'From'));
      expect(from.endsWith('<noreply-t030@example.test>')).toBe(true);
    },
  );

  it('имя отправителя с кириллицей и кавычками раскодируется как было', async () => {
    const fromName = 'Сервис "Двойные" «ёлочки»';

    const { raw } = await sendToStream(baseLetter, { fromName });

    expect(decodeWords(headerValue(raw, 'From'))).toContain('«ёлочки»');
    expect(decodeWords(headerValue(raw, 'From'))).toContain('Двойные');
  });

  it('конверт: отправитель SMTP_FROM, получатель только адрес письма', async () => {
    const { envelope, raw } = await sendToStream(baseLetter, { from: 'other-t030@example.test' });

    expect(envelope).toEqual({ from: 'other-t030@example.test', to: [RECIPIENT] });
    expect(headerValue(raw, 'To')).toBe(RECIPIENT);
  });

  it('тема с подделкой кодированного слова и «Bcc:» без перевода строки остаётся темой', async () => {
    const subject = '=?UTF-8?B?QmNjOiBldmls?= Bcc: evil@example.test';

    const { raw, envelope } = await sendToStream({ ...baseLetter, subject });

    expectNoInjectedHeaders(raw);
    expect(envelope.to).toEqual([RECIPIENT]);
  });
});

describe('tester-task-030: дополнительный заголовок в письме', () => {
  it('JSON с кавычками доходит без перекодирования одной строкой', async () => {
    const value = '{"track_links":0,"track_read":0}';

    const { raw } = await sendToStream(baseLetter, {
      extraHeader: { name: 'X-UNISENDER-GO', value },
    });

    // Имя заголовка nodemailer пишет как X-Unisender-Go: по RFC 5322 регистр имени
    // не важен. Значение — байт в байт и одной строкой.
    const lines = headerBlock(raw).split('\r\n');
    expect(lines.map((line) => line.toLowerCase())).toContain(
      `x-unisender-go: ${value}`.toLowerCase(),
    );
    expect(lines.some((line) => line.endsWith(`: ${value}`))).toBe(true);
    expect(raw).not.toMatch(/X-UNISENDER-GO: =\?/i);
  });

  it('значение 895 символов с двоеточиями: одной строкой, без переноса', async () => {
    const value = `a:${'b'.repeat(893)}`;

    const { raw } = await sendToStream(baseLetter, { extraHeader: { name: 'X-T', value } });

    expect(headerBlock(raw).split('\r\n')).toContain(`X-T: ${value}`);
  });

  it('заголовок есть в каждом письме, а не только в первом', async () => {
    const transport = streamTransport();
    const mailer = new SmtpMailer(settings({ extraHeader: { name: 'X-T', value: '1' } }), {
      transport,
    });

    await mailer.send(baseLetter);
    await mailer.send(baseLetter);

    expect(transport.sent.map((item) => headerValue(item.raw, 'X-T'))).toEqual(['1', '1']);
  });
});

// ---------- заглушка SMTP-сервера ----------

type Stage = 'ehlo' | 'starttls' | 'handshake' | 'auth' | 'mail' | 'rcpt' | 'data' | 'end';

type Scenario = {
  cert?: string;
  // Что ответить на этапе (вместо успеха). Строка без \r\n.
  reply?: Partial<Record<Stage, string>>;
  // На этом этапе сервер молчит.
  silentAt?: Stage;
  offerStartTls?: boolean;
};

type FakeSmtp = {
  port: number;
  // Всё, что пришло открытым текстом (до TLS).
  plain: () => string;
  // Всё, что пришло внутри TLS.
  secure: () => string;
};

let servers: Server[] = [];
let sockets: Socket[] = [];

afterEach(async () => {
  sockets.forEach((socket) => socket.destroy());
  sockets = [];
  await Promise.all(
    servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  servers = [];
});

function lineReader(onLine: (line: string) => void) {
  let buffer = '';
  return (chunk: Buffer) => {
    buffer += chunk.toString('latin1');
    let index = buffer.indexOf('\r\n');
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      onLine(line);
      index = buffer.indexOf('\r\n');
    }
  };
}

function fakeSmtp(scenario: Scenario): Promise<FakeSmtp> {
  const plain: string[] = [];
  const secure: string[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => undefined);
    const say = (writer: { write: (text: string) => unknown }, stage: Stage, ok: string) => {
      if (scenario.silentAt === stage) {
        return;
      }
      writer.write(`${scenario.reply?.[stage] ?? ok}\r\n`);
    };
    const onPlain = lineReader((line) => {
      const command = line.toUpperCase();
      if (command.startsWith('EHLO') || command.startsWith('HELO')) {
        const tls = scenario.offerStartTls === false ? '' : '250-STARTTLS\r\n';
        if (scenario.silentAt !== 'ehlo') {
          socket.write(`250-fake.test\r\n${tls}250 AUTH PLAIN LOGIN`.concat('\r\n'));
        }
      } else if (command.startsWith('STARTTLS')) {
        if (scenario.silentAt === 'starttls') {
          return;
        }
        socket.write('220 go ahead\r\n');
        socket.removeListener('data', onPlainData);
        if (scenario.silentAt === 'handshake') {
          return;
        }
        upgrade(socket);
      } else if (command.startsWith('QUIT')) {
        socket.end('221 bye\r\n');
      } else {
        // Команда открытым текстом после отказа от TLS — не должна приходить вовсе.
        socket.write('530 must issue STARTTLS first\r\n');
      }
    });
    const onPlainData = (chunk: Buffer) => {
      plain.push(chunk.toString('latin1'));
      onPlain(chunk);
    };
    socket.on('data', onPlainData);

    function upgrade(raw: Socket) {
      const tlsSocket = new TLSSocket(raw, {
        isServer: true,
        key: TEST_KEY,
        cert: scenario.cert ?? TEST_CERT,
      });
      tlsSocket.on('error', () => undefined);
      let inData = false;
      const onSecure = lineReader((line) => {
        if (inData) {
          // Само письмо приходит в secure(); здесь ждём только его конца.
          if (line === '.') {
            inData = false;
            say(tlsSocket, 'end', '250 queued');
          }
          return;
        }
        const command = line.toUpperCase();
        if (command.startsWith('EHLO')) {
          tlsSocket.write('250-fake.test\r\n250 AUTH PLAIN LOGIN\r\n');
        } else if (command.startsWith('AUTH')) {
          say(tlsSocket, 'auth', '235 ok');
        } else if (command.startsWith('MAIL FROM')) {
          say(tlsSocket, 'mail', '250 ok');
        } else if (command.startsWith('RCPT TO')) {
          say(tlsSocket, 'rcpt', '250 ok');
        } else if (command === 'DATA') {
          if (scenario.silentAt === 'data') {
            return;
          }
          inData = true;
          tlsSocket.write(`${scenario.reply?.data ?? '354 go'}\r\n`);
        } else if (command.startsWith('QUIT')) {
          tlsSocket.end('221 bye\r\n');
        } else if (command.startsWith('RSET')) {
          tlsSocket.write('250 ok\r\n');
        } else {
          tlsSocket.write('502 unknown\r\n');
        }
      });
      tlsSocket.on('data', (chunk: Buffer) => {
        secure.push(chunk.toString('latin1'));
        onSecure(chunk);
      });
    }

    socket.write('220 fake.test ESMTP\r\n');
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        plain: () => plain.join(''),
        secure: () => secure.join(''),
      });
    });
  });
}

// Транспорт с настройками продукта, где тестовый сертификат указан как доверенный.
function trustingTransport(mail: MailSettings, ca: string = TEST_CERT): LetterTransport {
  const options = smtpTransportOptions(mail);
  return nodemailer.createTransport({ ...options, tls: { ...options.tls, ca } });
}

async function failure(promise: Promise<void>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

const letter: Letter = {
  to: RECIPIENT,
  subject: 'Сервис: новый пароль',
  text: 'Ссылка: https://app.example.test/reset-password#token=secret-token-t030',
};

const secretBase64 = Buffer.from(PASSWORD).toString('base64');

function expectNoLoginIn(text: string) {
  expect(text).not.toMatch(/AUTH|MAIL FROM|RCPT TO/i);
  expect(text).not.toContain(PASSWORD);
  expect(text).not.toContain(secretBase64);
  expect(text).not.toContain('login-t030');
}

describe('tester-task-030: шифрование соединения', () => {
  it('самоподписанный сертификат: отказ, логин и письмо не отправлены ни открыто, ни в TLS', async () => {
    const server = await fakeSmtp({});
    const mailer = new SmtpMailer(settings({ port: server.port }));

    const error = await failure(mailer.send(letter));

    expect(error).toBeInstanceOf(Error);
    expect(server.plain()).toMatch(/STARTTLS/i);
    expectNoLoginIn(server.plain());
    expect(server.secure()).toBe('');
  });

  it('просроченный сертификат (даже если ему доверять): отказ, в TLS ничего не отправлено', async () => {
    const server = await fakeSmtp({ cert: EXPIRED_CERT });
    const mail = settings({ port: server.port });
    const mailer = new SmtpMailer(mail, { transport: trustingTransport(mail, EXPIRED_CERT) });

    const error = await failure(mailer.send(letter));

    expect(error).toBeInstanceOf(Error);
    expect(String((error as { message?: unknown }).message)).toMatch(/expired/i);
    expectNoLoginIn(server.plain());
    expect(server.secure()).toBe('');
  });

  it('сервер на STARTTLS отвечает отказом 454: письмо не уходит открытым текстом', async () => {
    const refusing = await fakeSmtpRefusingStartTls();
    const mailer = new SmtpMailer(settings({ port: refusing.port }));

    const error = await failure(mailer.send(letter));

    expect(error).toBeInstanceOf(Error);
    expectNoLoginIn(refusing.plain());
  });

  it('порт 465 (неявный TLS) к серверу без TLS: отказ, логин не отправлен', async () => {
    // Сервер говорит открытым текстом, а клиент ждёт TLS сразу: рукопожатие не состоится.
    // Порт 465 занять нельзя, поэтому проверяем настройки продукта для 465 на своём порту.
    const server = await fakeSmtp({});
    const options = smtpTransportOptions(settings({ port: 465 }));
    const transport = nodemailer.createTransport({ ...options, port: server.port });
    const mailer = new SmtpMailer(settings({ port: 465 }), { transport, timeoutMs: 3_000 });

    const error = await failure(mailer.send(letter));

    expect(error).toBeInstanceOf(Error);
    expectNoLoginIn(server.plain());
  });

  it('проверка: с доверенным сертификатом письмо доходит, логин и письмо только внутри TLS', async () => {
    const server = await fakeSmtp({});
    const mail = settings({ port: server.port });
    const mailer = new SmtpMailer(mail, { transport: trustingTransport(mail) });

    await mailer.send(letter);

    expectNoLoginIn(server.plain());
    expect(server.secure()).toMatch(/AUTH PLAIN/);
    expect(server.secure()).toContain(`RCPT TO:<${RECIPIENT}>`);
  });
});

async function fakeSmtpRefusingStartTls(): Promise<FakeSmtp> {
  const plain: string[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => undefined);
    socket.on(
      'data',
      lineReader((line) => {
        const command = line.toUpperCase();
        if (command.startsWith('EHLO')) {
          socket.write('250-fake.test\r\n250-STARTTLS\r\n250 AUTH PLAIN LOGIN\r\n');
        } else if (command.startsWith('STARTTLS')) {
          socket.write('454 TLS not available\r\n');
        } else if (command.startsWith('QUIT')) {
          socket.end('221 bye\r\n');
        } else {
          socket.write('250 ok\r\n');
        }
      }),
    );
    socket.on('data', (chunk: Buffer) => plain.push(chunk.toString('latin1')));
    socket.write('220 fake.test ESMTP\r\n');
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        plain: () => plain.join(''),
        secure: () => '',
      });
    });
  });
}

describe('tester-task-030: сервер молчит на каждом этапе', () => {
  it.each(['ehlo', 'starttls', 'handshake', 'auth', 'mail', 'rcpt', 'data', 'end'] as const)(
    'молчит на этапе %s: отправка обрывается по пределу, промис завершается',
    async (stage) => {
      const server = await fakeSmtp({ silentAt: stage });
      const mail = settings({ port: server.port });
      const mailer = new SmtpMailer(mail, { transport: trustingTransport(mail), timeoutMs: 400 });
      const started = performance.now();

      const error = await failure(mailer.send(letter));

      expect(error).toBeInstanceOf(Error);
      expect(performance.now() - started).toBeLessThan(8_000);
      const summary = mailErrorSummary(error);
      expect(summary.code).toMatch(/^E[A-Z0-9]+$/);
      expect(JSON.stringify(summary)).not.toContain(RECIPIENT);
    },
  );

  it('настоящий SmtpMailer без своего транспорта тоже обрывается на молчании после STARTTLS', async () => {
    const server = await fakeSmtp({ silentAt: 'handshake' });
    const mailer = new SmtpMailer(settings({ port: server.port }), { timeoutMs: 400 });

    const error = await failure(mailer.send(letter));

    expect(mailErrorSummary(error).code).toMatch(/^E[A-Z0-9]+$/);
  });
});

describe('tester-task-030: ответы сервера 4xx и 5xx', () => {
  it.each([
    ['AUTH 535', { auth: `535 5.7.8 bad credentials for login-t030 ${PASSWORD}` }, 535],
    ['AUTH 454', { auth: '454 4.7.0 temporary auth failure' }, 454],
    ['MAIL FROM 451', { mail: '451 4.3.0 try later' }, 451],
    ['RCPT TO 550', { rcpt: `550 5.1.1 <${RECIPIENT}>: no such user` }, 550],
    ['RCPT TO 452', { rcpt: `452 4.2.2 <${RECIPIENT}> mailbox full` }, 452],
    ['DATA 554', { data: '554 5.7.1 rejected' }, 554],
    [
      'конец письма 552',
      { end: `552 5.3.4 message for ${RECIPIENT} too big: secret-token-t030` },
      552,
    ],
  ] as const)('%s: отказ, в сводке для журнала только коды', async (_label, reply, code) => {
    const server = await fakeSmtp({ reply });
    const mail = settings({ port: server.port });
    const mailer = new SmtpMailer(mail, { transport: trustingTransport(mail) });

    const error = await failure(mailer.send(letter));

    expect(error).toBeInstanceOf(Error);
    const summary = mailErrorSummary(error);
    expect(summary.responseCode).toBe(code);
    expect(summary.code).toMatch(/^E[A-Z0-9]+$/);
    const text = JSON.stringify(summary);
    for (const secret of [RECIPIENT, PASSWORD, 'secret-token-t030', 'login-t030']) {
      expect(text).not.toContain(secret);
    }
  });
});

// ---------- маршруты регистрации и сброса пароля ----------

const ORIGIN = 'https://cabinet.example.test';
const USER_PASSWORD = 'пароль-пользователя-t030';
const EMAIL_SENT = { status: 'email_sent' };

let database: ProductTestDatabase;
let opened: FastifyInstance[] = [];
let counter = 0;

beforeAll(async () => {
  database = await createProductTestDatabase();
}, 120_000);

afterAll(async () => {
  await database.close();
});

afterEach(async () => {
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

function newEmail(): string {
  counter += 1;
  return `t030-user${counter}@example.test`;
}

function appWith(mailer: Mailer) {
  const logs = captureLogs();
  const app = buildApp({
    logLevel: 'trace',
    logStream: logs.stream,
    cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Сервис', mailer },
  });
  opened.push(app);
  return { app, logs };
}

function post(app: FastifyInstance, url: string, payload: object): Promise<LightMyRequestResponse> {
  return app.inject({ method: 'POST', url, payload, headers: { origin: ORIGIN } });
}

// Ответ без изменчивых заголовков: код, тело и набор имён заголовков.
function shape(response: LightMyRequestResponse) {
  const names = Object.keys(response.headers)
    .filter((name) => !['date', 'content-length', 'x-request-id'].includes(name))
    .sort();
  return { status: response.statusCode, body: response.body, names };
}

describe('tester-task-030: ответы при падающей и зависшей отправке', () => {
  let unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeAll(() => {
    process.on('unhandledRejection', onUnhandled);
  });

  afterAll(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  afterEach(() => {
    unhandled = [];
  });

  const failing: Mailer = {
    send: () =>
      Promise.reject(
        Object.assign(new Error(`550 ${RECIPIENT} unknown, token secret-token-t030`), {
          code: 'EENVELOPE',
          responseCode: 550,
        }),
      ),
  };
  const throwingSync: Mailer = {
    send: () => {
      throw new Error('синхронный сбой');
    },
  };
  const hanging: Mailer = { send: () => new Promise<void>(() => undefined) };

  it.each([
    ['падает', failing],
    ['зависает', hanging],
  ])(
    'отправка %s: регистрация новой и занятой почты, сброс есть/нет — один и тот же ответ',
    async (_label, mailer) => {
      const { app } = appWith(mailer);
      const email = newEmail();

      const fresh = await post(app, '/api/auth/register', {
        email,
        password: USER_PASSWORD,
        consent: true,
      });
      const taken = await post(app, '/api/auth/register', {
        email,
        password: USER_PASSWORD,
        consent: true,
      });
      const known = await post(app, '/api/auth/request-password-reset', { email });
      const unknown = await post(app, '/api/auth/request-password-reset', { email: newEmail() });
      const resend = await post(app, '/api/auth/resend-verification', { email });
      const resendUnknown = await post(app, '/api/auth/resend-verification', {
        email: newEmail(),
      });

      const all = [fresh, taken, known, unknown, resend, resendUnknown];
      for (const response of all) {
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(EMAIL_SENT);
      }
      expect(shape(taken)).toEqual(shape(fresh));
      expect(shape(unknown)).toEqual(shape(known));
      expect(shape(resendUnknown)).toEqual(shape(resend));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    },
  );

  it('отправка падает: в журнале код, без адреса, токена и текста ошибки; отклонений нет', async () => {
    const { app, logs } = appWith(failing);
    const email = newEmail();

    await post(app, '/api/auth/register', { email, password: USER_PASSWORD, consent: true });
    await post(app, '/api/auth/request-password-reset', { email });

    await vi.waitFor(() => expect(logs.text().match(/письмо не отправлено/g)).toHaveLength(2));
    const text = logs.text();
    expect(text).toContain('EENVELOPE');
    expect(text).not.toContain(email);
    expect(text).not.toContain(RECIPIENT);
    expect(text).not.toContain('secret-token-t030');
    expect(text).not.toContain('#token=');
    expect(unhandled).toEqual([]);
  });

  it('отправка бросает синхронно: ответ сервера — 500 или тот же, процесс не падает', async () => {
    const { app } = appWith(throwingSync);
    const email = newEmail();

    const response = await post(app, '/api/auth/register', {
      email,
      password: USER_PASSWORD,
      consent: true,
    });

    // Mailer по контракту возвращает промис; синхронный throw — нарушение контракта.
    // Требуем только, чтобы ответ пришёл и не раскрыл текста ошибки.
    expect(response.body).not.toContain('синхронный сбой');
    expect(unhandled).toEqual([]);
  });

  it('настоящий SmtpMailer, сервер отвечает 550 с адресом и паролем: в журнале только коды', async () => {
    const server = await fakeSmtp({
      reply: { rcpt: `550 5.1.1 no such user; auth ${PASSWORD}` },
    });
    const mail = settings({ port: server.port });
    const { app, logs } = appWith(new SmtpMailer(mail, { transport: trustingTransport(mail) }));
    const email = newEmail();

    const response = await post(app, '/api/auth/register', {
      email,
      password: USER_PASSWORD,
      consent: true,
    });

    expect(response.json()).toEqual(EMAIL_SENT);
    await vi.waitFor(() => expect(logs.text()).toContain('письмо не отправлено'), {
      timeout: 10_000,
    });
    const text = logs.text();
    expect(text).toContain('"responseCode":550');
    for (const secret of [email, PASSWORD, secretBase64, 'login-t030', 'no such user']) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(/token=/);
  });

  it('настоящий SmtpMailer, сервер молчит: ответ приходит до предела отправки, сбой потом в журнале', async () => {
    const server = await fakeSmtp({ silentAt: 'auth' });
    const mail = settings({ port: server.port });
    const mailer = new SmtpMailer(mail, { transport: trustingTransport(mail), timeoutMs: 1_500 });
    const { app, logs } = appWith(mailer);
    const email = newEmail();

    const response = await post(app, '/api/auth/request-password-reset', { email: newEmail() });
    const registered = await post(app, '/api/auth/register', {
      email,
      password: USER_PASSWORD,
      consent: true,
    });

    expect(response.json()).toEqual(EMAIL_SENT);
    expect(registered.json()).toEqual(EMAIL_SENT);
    expect(logs.text()).not.toContain('письмо не отправлено');
    await vi.waitFor(() => expect(logs.text()).toContain('письмо не отправлено'), {
      timeout: 15_000,
    });
    expect(unhandled).toEqual([]);
  });
});

// ---------- server.ts отдельным процессом ----------

const serverFile = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const PROCESS_LIMIT = 60_000;

type ProcessResult = { exitCode: number | null; stdout: string; stderr: string };

function runServer(env: Record<string, string>): Promise<ProcessResult> {
  const childEnv: Record<string, string | undefined> = { ...process.env, ...env };
  for (const name of Object.keys(childEnv)) {
    if (name.startsWith('SMTP_') && !(name in env)) {
      delete childEnv[name];
    }
  }
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', serverFile],
      { env: childEnv, timeout: PROCESS_LIMIT },
      (_error, stdout, stderr) => resolve({ exitCode: child.exitCode, stdout, stderr }),
    );
  });
}

describe.concurrent('tester-task-030: server.ts с неверными настройками SMTP', () => {
  it(
    'частичный набор: код выхода 1, названы недостающие, значений нет',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runServer({
        HOST: '127.0.0.1',
        PORT: '39999',
        SMTP_HOST: 'smtp-secret-host-t030.example.test',
        SMTP_PASSWORD: PASSWORD,
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('SMTP_PORT');
      expect(result.stderr).toContain('SMTP_USER');
      expect(result.stderr).toContain('SMTP_FROM');
      const all = result.stdout + result.stderr;
      expect(all).not.toContain(PASSWORD);
      expect(all).not.toContain('smtp-secret-host-t030');
      expect(all).not.toMatch(/\n\s+at /);
    },
  );

  it(
    'неверный SMTP_EXTRA_HEADER с секретом: код 1, значения нет в выводе',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runServer({
        HOST: '127.0.0.1',
        PORT: '39999',
        SMTP_HOST: 'smtp.example.test',
        SMTP_PORT: '587',
        SMTP_USER: 'login-t030',
        SMTP_PASSWORD: PASSWORD,
        SMTP_FROM: 'noreply@example.test',
        SMTP_EXTRA_HEADER: 'Bcc: hidden-t030@example.test',
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('SMTP_EXTRA_HEADER');
      const all = result.stdout + result.stderr;
      expect(all).not.toContain('hidden-t030');
      expect(all).not.toContain(PASSWORD);
    },
  );
});
