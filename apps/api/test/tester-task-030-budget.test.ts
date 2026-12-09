import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { ConfigError, loadConfig } from '../src/config.ts';
import { buildApp } from '../src/app.ts';
import { MemoryMailer, type Letter, type Mailer } from '../src/modules/auth/mailer.ts';
import { ServerLetterBudget } from '../src/modules/auth/server-letter-budget.ts';
import { captureLogs, type LogCapture } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// tester, TASK-030 повторно: общий предел отправленных писем на сервер (С-1).
// 1) ServerLetterBudget с управляемыми часами: границы N и N+1, открытие окон ровно через
//    час и сутки, предупреждение один раз за окно и снова в новом окне.
// 2) Маршруты (PGlite): все четыре вида писем тратят один предел, сбой SMTP учитывается
//    и не ломает ответ, ответ при исчерпанном пределе совпадает с обычным.
// 3) Настройки MAIL_HOURLY_LIMIT и MAIL_DAILY_LIMIT: границы и неверные значения.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function clock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function takeMany(budget: ServerLetterBudget, count: number) {
  return Array.from({ length: count }, () => budget.take());
}

describe('tester-task-030: ServerLetterBudget, границы', () => {
  it.each([1, 2, 60])('часовой предел %i: ровно N писем уходит, N+1-е нет', (hourly) => {
    const budget = new ServerLetterBudget({ hourly, daily: 10_000 }, clock().now);

    const decisions = takeMany(budget, hourly + 1);

    expect(decisions.slice(0, hourly).every((item) => item.allowed)).toBe(true);
    expect(decisions[hourly]).toEqual({
      allowed: false,
      window: 'hourly',
      limit: hourly,
      warn: true,
    });
  });

  it('суточный предел меньше часового: держит суточный, N-е уходит, N+1-е нет', () => {
    const budget = new ServerLetterBudget({ hourly: 10, daily: 3 }, clock().now);

    const decisions = takeMany(budget, 4);

    expect(decisions.slice(0, 3).every((item) => item.allowed)).toBe(true);
    expect(decisions[3]).toMatchObject({ allowed: false, window: 'daily', limit: 3 });
  });

  it('отказы не тратят предел: после открытия окна снова ровно N писем', () => {
    const time = clock();
    const budget = new ServerLetterBudget({ hourly: 2, daily: 1_000 }, time.now);
    takeMany(budget, 10);

    time.advance(HOUR);
    const decisions = takeMany(budget, 3);

    expect(decisions.map((item) => item.allowed)).toEqual([true, true, false]);
  });

  it('часовое окно: за миллисекунду до часа закрыто, ровно через час открыто', () => {
    const time = clock();
    const budget = new ServerLetterBudget({ hourly: 1, daily: 1_000 }, time.now);
    expect(budget.take().allowed).toBe(true);

    time.advance(HOUR - 1);
    expect(budget.take().allowed).toBe(false);
    time.advance(1);
    expect(budget.take().allowed).toBe(true);
  });

  it('суточное окно: через 23 часа 59 минут закрыто, ровно через сутки открыто', () => {
    const time = clock();
    const budget = new ServerLetterBudget({ hourly: 1_000, daily: 2 }, time.now);
    takeMany(budget, 2);

    time.advance(DAY - 60_000);
    expect(budget.take()).toMatchObject({ allowed: false, window: 'daily' });
    time.advance(60_000);
    expect(budget.take().allowed).toBe(true);
  });

  it('окно отсчитывается от первого письма, а не от отказа', () => {
    const time = clock();
    const budget = new ServerLetterBudget({ hourly: 1, daily: 1_000 }, time.now);
    budget.take();
    time.advance(HOUR / 2);
    budget.take(); // отказ на середине часа окно не сдвигает

    time.advance(HOUR / 2);

    expect(budget.take().allowed).toBe(true);
  });
});

describe('tester-task-030: ServerLetterBudget, предупреждение', () => {
  it('внутри одного часового окна предупреждение одно, в новом окне снова одно', () => {
    const time = clock();
    const budget = new ServerLetterBudget({ hourly: 2, daily: 1_000 }, time.now);

    const first = takeMany(budget, 6);
    time.advance(HOUR);
    const second = takeMany(budget, 6);

    const warns = (items: ReturnType<typeof takeMany>) =>
      items.filter((item) => !item.allowed && item.warn).length;
    expect(warns(first)).toBe(1);
    expect(warns(second)).toBe(1);
    expect(second[2]).toMatchObject({ allowed: false, window: 'hourly', warn: true });
  });

  it('суточный предел через несколько часов: одно предупреждение за сутки, снова через сутки', () => {
    const time = clock();
    const budget = new ServerLetterBudget({ hourly: 5, daily: 2 }, time.now);
    const all = [...takeMany(budget, 4)];
    for (let hour = 1; hour < 24; hour += 1) {
      time.advance(HOUR);
      all.push(...takeMany(budget, 3));
    }

    expect(all.filter((item) => !item.allowed && item.warn)).toHaveLength(1);
    expect(all.filter((item) => item.allowed)).toHaveLength(2);

    time.advance(HOUR);
    const nextDay = takeMany(budget, 4);
    expect(nextDay.filter((item) => item.allowed)).toHaveLength(2);
    expect(nextDay.filter((item) => !item.allowed && item.warn)).toHaveLength(1);
  });

  it('сначала часовой, потом суточный: по одному предупреждению на каждое окно', () => {
    const time = clock();
    const budget = new ServerLetterBudget({ hourly: 2, daily: 3 }, time.now);
    const decisions = takeMany(budget, 4);
    time.advance(HOUR);
    decisions.push(...takeMany(budget, 4));

    const warned = decisions.filter((item) => !item.allowed && item.warn);
    expect(warned.map((item) => (item.allowed ? '' : item.window))).toEqual(['hourly', 'daily']);
  });

  it('решение содержит только окно и число, без писем и адресов', () => {
    const budget = new ServerLetterBudget({ hourly: 1, daily: 10 }, clock().now);
    budget.take();

    expect(Object.keys(budget.take()).sort()).toEqual(['allowed', 'limit', 'warn', 'window']);
  });
});

// ---------- маршруты ----------

const ORIGIN = 'https://cabinet.example.test';
const PASSWORD = 'пароль-t030-budget';
const EMAIL_SENT = { status: 'email_sent' };

let database: ProductTestDatabase;
let opened: FastifyInstance[] = [];
let counter = 0;
let ipCounter = 0;

beforeAll(async () => {
  database = await createProductTestDatabase();
}, 120_000);

afterAll(async () => {
  await database.close();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

function newEmail(): string {
  counter += 1;
  return `t030-budget${counter}@example.test`;
}

// Каждый запрос со своего IP: пределы по IP не мешают проверять общий.
function post(app: FastifyInstance, url: string, payload: object): Promise<LightMyRequestResponse> {
  ipCounter += 1;
  return app.inject({
    method: 'POST',
    url,
    payload,
    headers: { origin: ORIGIN },
    remoteAddress: `10.77.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`,
  });
}

function limitedApp(mailer: Mailer, mailLimits: { hourly: number; daily: number }) {
  const logs = captureLogs();
  const app = buildApp({
    logLevel: 'info',
    logStream: logs.stream,
    cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Сервис', mailer, mailLimits },
  });
  opened.push(app);
  return { app, logs };
}

const warnings = (logs: LogCapture) => logs.lines.filter((line) => line.includes('общий предел'));

function shape(response: LightMyRequestResponse) {
  const names = Object.keys(response.headers)
    .filter((name) => !['date', 'content-length', 'x-request-id'].includes(name))
    .sort();
  return { status: response.statusCode, body: response.body, names };
}

describe('tester-task-030: общий предел в маршрутах', () => {
  it('все четыре вида писем тратят один предел', async () => {
    const mailer = new MemoryMailer();
    const { app, logs } = limitedApp(mailer, { hourly: 4, daily: 100 });
    const email = newEmail();

    await post(app, '/api/auth/register', { email, password: PASSWORD, consent: true }); // подтверждение
    await post(app, '/api/auth/resend-verification', { email }); // повтор
    await post(app, '/api/auth/register', { email, password: PASSWORD, consent: true }); // попытка регистрации
    await post(app, '/api/auth/request-password-reset', { email }); // сброс
    const subjects = mailer.sent.map((letter) => letter.subject);

    expect(subjects).toHaveLength(4);
    expect(new Set(subjects).size).toBe(3); // подтверждение дважды, попытка, сброс
    expect(subjects.some((subject) => /новый пароль/.test(subject))).toBe(true);
    expect(subjects.some((subject) => /попытка регистрации/.test(subject))).toBe(true);

    // Пятое письмо любого вида уже не уходит.
    const other = newEmail();
    await post(app, '/api/auth/register', { email: other, password: PASSWORD, consent: true });
    await post(app, '/api/auth/request-password-reset', { email });
    await post(app, '/api/auth/resend-verification', { email });
    await post(app, '/api/auth/register', { email, password: PASSWORD, consent: true });

    expect(mailer.sent).toHaveLength(4);
    expect(warnings(logs)).toHaveLength(1);
  });

  it('ответ при исчерпанном пределе совпадает с обычным по коду, телу и заголовкам', async () => {
    const mailer = new MemoryMailer();
    const { app } = limitedApp(mailer, { hourly: 1, daily: 100 });

    const normal = await post(app, '/api/auth/register', {
      email: newEmail(),
      password: PASSWORD,
      consent: true,
    });
    const limited = await post(app, '/api/auth/register', {
      email: newEmail(),
      password: PASSWORD,
      consent: true,
    });
    const resetLimited = await post(app, '/api/auth/request-password-reset', {
      email: newEmail(),
    });

    expect(mailer.sent).toHaveLength(1);
    expect(normal.json()).toEqual(EMAIL_SENT);
    expect(shape(limited)).toEqual(shape(normal));
    expect(shape(resetLimited)).toEqual(shape(normal));
  });

  it('предупреждение: уровень warn, только окно и число, нет ни одного адреса почты', async () => {
    const mailer = new MemoryMailer();
    const { app, logs } = limitedApp(mailer, { hourly: 1, daily: 100 });
    const emails = [newEmail(), newEmail(), newEmail()];

    for (const email of emails) {
      await post(app, '/api/auth/register', { email, password: PASSWORD, consent: true });
    }

    const [line] = warnings(logs);
    expect(warnings(logs)).toHaveLength(1);
    expect(line).toMatch(/"level":40/);
    expect(line).toContain('"mailLimit":"hourly"');
    expect(line).toContain('"limit":1');
    expect(line).not.toMatch(/@/);
    for (const email of emails) {
      expect(logs.text()).not.toContain(email);
    }
  });

  it('предупреждение повторяется в новом часовом окне, но не внутри одного', async () => {
    const realNow = Date.now.bind(Date);
    let shift = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
    const mailer = new MemoryMailer();
    const { app, logs } = limitedApp(mailer, { hourly: 1, daily: 100 });

    for (let index = 0; index < 3; index += 1) {
      await post(app, '/api/auth/register', {
        email: newEmail(),
        password: PASSWORD,
        consent: true,
      });
    }
    expect(warnings(logs)).toHaveLength(1);

    shift = HOUR + 1_000;
    for (let index = 0; index < 3; index += 1) {
      await post(app, '/api/auth/register', {
        email: newEmail(),
        password: PASSWORD,
        consent: true,
      });
    }

    expect(mailer.sent).toHaveLength(2);
    expect(warnings(logs)).toHaveLength(2);
  });

  it('сбой SMTP: письмо учтено в пределе, ответ тот же, счётчик не ломается', async () => {
    const attempts: Letter[] = [];
    const failing: Mailer = {
      send: (letter) => {
        attempts.push(letter);
        return Promise.reject(Object.assign(new Error('boom'), { code: 'ECONNECTION' }));
      },
    };
    const { app, logs } = limitedApp(failing, { hourly: 2, daily: 100 });

    const responses = [];
    for (let index = 0; index < 4; index += 1) {
      responses.push(
        await post(app, '/api/auth/register', {
          email: newEmail(),
          password: PASSWORD,
          consent: true,
        }),
      );
    }

    for (const response of responses) {
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(EMAIL_SENT);
    }
    expect(attempts).toHaveLength(2);
    await vi.waitFor(() =>
      expect(logs.text().match(/письмо не отправлено/g) ?? []).toHaveLength(2),
    );
    expect(warnings(logs)).toHaveLength(1);
  });

  it('зависшая отправка тоже учитывается, ответы приходят', async () => {
    let calls = 0;
    const hanging: Mailer = {
      send: () => {
        calls += 1;
        return new Promise<void>(() => undefined);
      },
    };
    const { app } = limitedApp(hanging, { hourly: 2, daily: 100 });

    for (let index = 0; index < 3; index += 1) {
      const response = await post(app, '/api/auth/register', {
        email: newEmail(),
        password: PASSWORD,
        consent: true,
      });
      expect(response.json()).toEqual(EMAIL_SENT);
    }

    expect(calls).toBe(2);
  });

  it('у каждого приложения свой предел (новый сервер начинает с нуля)', async () => {
    const firstMailer = new MemoryMailer();
    const secondMailer = new MemoryMailer();
    const first = limitedApp(firstMailer, { hourly: 1, daily: 100 });
    const second = limitedApp(secondMailer, { hourly: 1, daily: 100 });

    await post(first.app, '/api/auth/register', {
      email: newEmail(),
      password: PASSWORD,
      consent: true,
    });
    await post(second.app, '/api/auth/register', {
      email: newEmail(),
      password: PASSWORD,
      consent: true,
    });

    expect(firstMailer.sent).toHaveLength(1);
    expect(secondMailer.sent).toHaveLength(1);
  });
});

// ---------- настройки ----------

const cabinetEnv = {
  DATABASE_URL: 'postgres://saas_app:pw@127.0.0.1:5432/saas',
  CABINET_URL: 'https://cabinet.example.test',
};

function limitsOf(env: Record<string, string>) {
  return loadConfig({ ...cabinetEnv, ...env }).cabinet?.mailLimits;
}

function errorText(env: Record<string, string>): string {
  try {
    loadConfig({ ...cabinetEnv, ...env });
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('ожидался отказ запуска');
}

describe('tester-task-030: MAIL_HOURLY_LIMIT и MAIL_DAILY_LIMIT', () => {
  it('не заданы и пустые строки: значения по умолчанию 60 и 300', () => {
    expect(limitsOf({})).toEqual({ hourly: 60, daily: 300 });
    expect(limitsOf({ MAIL_HOURLY_LIMIT: '', MAIL_DAILY_LIMIT: '' })).toEqual({
      hourly: 60,
      daily: 300,
    });
  });

  it.each([
    ['1', '1'],
    ['10000', '100000'],
    ['  7  ', '  8 '],
  ])(
    'границы и пробелы: MAIL_HOURLY_LIMIT=%j, MAIL_DAILY_LIMIT=%j принимаются',
    (hourly, daily) => {
      expect(limitsOf({ MAIL_HOURLY_LIMIT: hourly, MAIL_DAILY_LIMIT: daily })).toEqual({
        hourly: Number(hourly),
        daily: Number(daily),
      });
    },
  );

  it.each([
    ['MAIL_HOURLY_LIMIT', '0'],
    ['MAIL_HOURLY_LIMIT', '-1'],
    ['MAIL_HOURLY_LIMIT', '1.5'],
    ['MAIL_HOURLY_LIMIT', 'abc'],
    ['MAIL_HOURLY_LIMIT', '10001'],
    ['MAIL_HOURLY_LIMIT', '   '],
    ['MAIL_DAILY_LIMIT', '0'],
    ['MAIL_DAILY_LIMIT', '-300'],
    ['MAIL_DAILY_LIMIT', '2.5'],
    ['MAIL_DAILY_LIMIT', 'триста'],
    ['MAIL_DAILY_LIMIT', '100001'],
    ['MAIL_DAILY_LIMIT', 'Infinity'],
  ])('%s=%j: отказ запуска с именем переменной', (name, value) => {
    const text = errorText({ [name]: value });

    expect(text).toContain(name);
  });

  it('SERVICE_NAME с переводом строки в середине: отказ без значения', () => {
    for (const value of ['Сервис\nBcc: x@example.test', 'Сер\r\nвис', 'A\rB']) {
      const text = errorText({ SERVICE_NAME: value });
      expect(text).toContain('SERVICE_NAME');
      expect(text).not.toContain('x@example.test');
    }
  });

  it('SERVICE_NAME с переводом строки только по краям: обрезается, название без него', () => {
    expect(loadConfig({ ...cabinetEnv, SERVICE_NAME: '\r\nСервис\n' }).cabinet?.serviceName).toBe(
      'Сервис',
    );
  });
});
