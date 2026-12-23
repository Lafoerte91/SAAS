import { spawn } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq } from 'drizzle-orm';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { users } from '../src/db/index.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { RateLimiter } from '../src/modules/auth/rate-limiter.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';
import { productionEnv } from './helpers/production-env.ts';

// tester, TASK-020: граничные случаи серверной части задачи.
// - GET /api/dev/letters: настоящий запуск server.ts при NODE_ENV=production и DEV_LETTERS=true;
// - Л-6: общий предел писем на весь сервер (окно, учёт отклонённых запросов, письмо не уходит);
// - Л-5: RateLimiter.forgive(key, windowStart) на границе окна.
// Внешних сервисов нет: письма в заглушке MemoryMailer, база PGlite в памяти.

const ORIGIN = 'https://cabinet.example.test';
const PASSWORD = 'пароль-для-теста-1';
const HOUR = 60 * 60_000;

// ---------- Л-5: forgive на границе окна (без базы) ----------

function clock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    set: (value: number) => {
      now = value;
    },
  };
}

describe('RateLimiter: граница окна и forgive (Л-5)', () => {
  it('за 1 мс до конца окна предел ещё действует, ровно в конце окна снят', () => {
    const time = clock();
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000 }, time.now);
    const windowStart = limiter.record('k');

    time.set(windowStart + 999);
    expect(limiter.isLimited('k')).toBe(true);
    expect(limiter.take('k')).toBe(false);

    time.set(windowStart + 1000);
    expect(limiter.isLimited('k')).toBe(false);
    expect(limiter.take('k')).toBe(true);
  });

  it('forgive в последнюю мс того же окна снимает попытку', () => {
    const time = clock();
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000 }, time.now);
    const windowStart = limiter.record('k');

    time.set(windowStart + 999);
    limiter.forgive('k', windowStart);

    expect(limiter.isLimited('k')).toBe(false);
  });

  it('forgive ровно в момент смены окна ничего не снимает с нового окна', () => {
    const time = clock();
    const limiter = new RateLimiter({ limit: 2, windowMs: 1000 }, time.now);
    const oldWindow = limiter.record('k');

    time.set(oldWindow + 1000);
    const newWindow = limiter.record('k');
    limiter.record('k');
    limiter.forgive('k', oldWindow);

    expect(newWindow).toBe(oldWindow + 1000);
    expect(limiter.isLimited('k')).toBe(true);
  });

  it('forgive с чужим началом окна (не тем, что вернул record) ничего не снимает', () => {
    const time = clock();
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000 }, time.now);
    const windowStart = limiter.record('k');

    limiter.forgive('k', windowStart + 1);
    limiter.forgive('k', windowStart - 1);
    limiter.forgive('k', Number.NaN);

    expect(limiter.isLimited('k')).toBe(true);
  });

  it('forgive одного ключа не трогает другой ключ с тем же началом окна', () => {
    const time = clock();
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000 }, time.now);
    const windowA = limiter.record('a');
    const windowB = limiter.record('b');

    limiter.forgive('a', windowA);

    expect(windowA).toBe(windowB);
    expect(limiter.isLimited('a')).toBe(false);
    expect(limiter.isLimited('b')).toBe(true);
  });

  it('record в том же окне возвращает то же начало окна', () => {
    const time = clock();
    const limiter = new RateLimiter({ limit: 5, windowMs: 1000 }, time.now);
    const first = limiter.record('k');
    time.set(first + 500);

    expect(limiter.record('k')).toBe(first);
  });
});

// ---------- GET /api/dev/letters без процесса ----------

describe('GET /api/dev/letters: выключен', () => {
  let opened: FastifyInstance[] = [];

  afterEach(async () => {
    await Promise.all(opened.map((app) => app.close()));
    opened = [];
  });

  it('настройки NODE_ENV=production и DEV_LETTERS=true дают приложение без маршрута: 404, писем нет', async () => {
    // TASK-026: при NODE_ENV=production обязателен полный набор настроек боевого сервера.
    const config = loadConfig({ ...productionEnv, DEV_LETTERS: 'true' });
    const mailer = new MemoryMailer();
    await mailer.send({ to: 'a@example.test', subject: 'тема', text: 'secret_link_token' });
    const app = buildApp({
      cabinet: {
        url: ORIGIN,
        origins: [ORIGIN],
        serviceName: 'Тестовый сервис',
        mailer,
        ...(config.devLetters ? { devLetters: mailer } : {}),
      },
    });
    opened.push(app);

    for (const url of ['/api/dev/letters', '/api/dev/letters/', '/api/dev/letters?all=1']) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('secret_link_token');
    }
  });

  it.each(['production', 'test', undefined])(
    'DEV_LETTERS не задан, NODE_ENV=%s: выключен',
    (nodeEnv) => {
      // TASK-026: при NODE_ENV=production без полного набора настроек сервер не запускается.
      const base = nodeEnv === 'production' ? productionEnv : {};
      const env: Record<string, string | undefined> = { ...base, NODE_ENV: nodeEnv };
      expect(loadConfig(env).devLetters).toBe(false);
    },
  );

  // TASK-034: значение не в точном виде (PRODUCTION) теперь ошибка настроек, а не режим
  // разработки, поэтому маршрут писем тем более не включается.
  it('NODE_ENV=PRODUCTION, DEV_LETTERS=true: ошибка настроек', () => {
    expect(() => loadConfig({ NODE_ENV: 'PRODUCTION', DEV_LETTERS: 'true' })).toThrow(/NODE_ENV/);
  });

  it.each([' true', 'true ', 'on'])('DEV_LETTERS=%j: ошибка настроек, а не включение', (value) => {
    expect(() => loadConfig({ DEV_LETTERS: value })).toThrow(/DEV_LETTERS/);
  });

  // Строка `DEV_LETTERS=` в .env: пустое значение по правилу loadConfig считается «не задано».
  it('DEV_LETTERS= (пусто): выключен', () => {
    expect(loadConfig({ DEV_LETTERS: '' }).devLetters).toBe(false);
  });
});

// ---------- GET /api/dev/letters: настоящий запуск server.ts ----------

const serverFile = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const processLimit = 60_000;

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

// Запускает server.ts отдельным процессом, ждёт строку о запуске и делает GET на path.
// Запрос идёт на локальный сервер этой машины, не во внешнюю сеть. База не нужна:
// соединения открываются при первом запросе к базе, а маршрут писем её не трогает.
async function getFromRealServer(
  env: Record<string, string>,
  path: string,
): Promise<{ status: number; body: string }> {
  const port = await findFreePort();
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgres://saas_app:pw@127.0.0.1:1/saas',
    CABINET_URL: ORIGIN,
    ...env,
  };
  // Переменная не передана тестом: у процесса её нет совсем (а не берётся из окружения).
  if (!('DEV_LETTERS' in env)) {
    delete childEnv['DEV_LETTERS'];
  }
  const child = spawn(process.execPath, ['--import', 'tsx', serverFile], { env: childEnv });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('сервер не запустился вовремя')),
        processLimit,
      );
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('Сервер запущен')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`сервер завершился с кодом ${code}`));
      });
    });
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, body: await response.text() };
  } finally {
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('exit', () => resolve());
    });
    child.kill();
    await exited;
  }
}

// Запускает server.ts и ждёт, пока процесс завершится сам (сервер не должен подняться).
function runUntilExit(
  env: Record<string, string>,
): Promise<{ exitCode: number | null; stderr: string }> {
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    HOST: '127.0.0.1',
    // Порт не откроется: сервер завершится раньше, на проверке настроек.
    PORT: '1',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'postgres://saas_app:pw@127.0.0.1:1/saas',
    CABINET_URL: ORIGIN,
    ...env,
  };
  // Настройки боевого сервера из окружения машины, где идут тесты, сюда не попадают.
  for (const name of ['TRUST_PROXY', 'PUBLIC_URL', 'BOT_TOKEN_ENCRYPTION_KEY', 'CABINET_ORIGINS']) {
    delete childEnv[name];
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', serverFile], { env: childEnv });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => child.kill(), processLimit);
    // close, а не exit: к этому моменту stderr прочитан до конца.
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stderr });
    });
  });
}

describe.concurrent('GET /api/dev/letters: запуск server.ts отдельным процессом', () => {
  // TASK-026: боевой сервер без полного набора настроек не запускается вовсе, а с полным
  // набором ему нужна живая база (очередь ботов), поэтому маршрут писем здесь проверяется
  // так: сервер с DEV_LETTERS=true при NODE_ENV=production не поднимается без настроек
  // боевого сервера. Что DEV_LETTERS при полном наборе не действует, проверяет
  // in-process тест выше (loadConfig + buildApp).
  it(
    'NODE_ENV=production и DEV_LETTERS=true без настроек боевого сервера: не запускается (код 1)',
    { timeout: processLimit + 15_000 },
    async () => {
      const result = await runUntilExit({ NODE_ENV: 'production', DEV_LETTERS: 'true' });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/TRUST_PROXY: обязательна при NODE_ENV=production/);
    },
  );

  it(
    'NODE_ENV=development и DEV_LETTERS=true: маршрут есть (200, писем нет)',
    { timeout: processLimit + 15_000 },
    async () => {
      const result = await getFromRealServer(
        { NODE_ENV: 'development', DEV_LETTERS: 'true' },
        '/api/dev/letters',
      );
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toEqual({ letters: [] });
    },
  );

  it(
    'NODE_ENV=development, DEV_LETTERS не задан: маршрута нет (404)',
    { timeout: processLimit + 15_000 },
    async () => {
      const result = await getFromRealServer({ NODE_ENV: 'development' }, '/api/dev/letters');
      expect(result.status).toBe(404);
      expect(result.body).not.toContain('letters');
    },
  );
});

// ---------- Л-6: общий предел писем на весь сервер (база PGlite) ----------

describe('общий предел писем на весь сервер (Л-6)', () => {
  let database: ProductTestDatabase;
  let opened: FastifyInstance[] = [];
  let emailCounter = 0;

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
    emailCounter += 1;
    return `t20-${emailCounter}@example.test`;
  }

  function newApp() {
    const mailer = new MemoryMailer();
    const app = buildApp({
      cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Тестовый сервис', mailer },
    });
    opened.push(app);
    return { app, mailer };
  }

  function post(
    app: FastifyInstance,
    url: string,
    payload: object,
    ip: string,
  ): Promise<LightMyRequestResponse> {
    return app.inject({
      method: 'POST',
      url,
      payload,
      headers: { origin: ORIGIN },
      remoteAddress: ip,
    });
  }

  it(
    'отклонённые по IP не тратят общий предел; сверх 200: 429, письма и пользователя нет; через час снова можно',
    { timeout: 240_000 },
    async () => {
      // Часы сервера под управлением теста: так видна граница часового окна.
      const realNow = Date.now.bind(Date);
      let shift = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
      const { app, mailer } = newApp();
      const codes: number[] = [];

      // Один IP: 20 запросов в пределе, ещё 15 отклонены по IP.
      for (let attempt = 0; attempt < 35; attempt += 1) {
        const response = await post(
          app,
          '/api/auth/request-password-reset',
          { email: newEmail() },
          '10.20.0.1',
        );
        codes.push(response.statusCode);
      }
      expect(codes.slice(0, 20).every((code) => code === 200)).toBe(true);
      expect(codes.slice(20).every((code) => code === 429)).toBe(true);

      // Ещё 180 с разных IP (по 10 с каждого): все проходят, отклонённые выше общий предел не тратили.
      const more: number[] = [];
      for (let attempt = 0; attempt < 180; attempt += 1) {
        const response = await post(
          app,
          '/api/auth/request-password-reset',
          { email: newEmail() },
          `10.21.${Math.floor(attempt / 10)}.1`,
        );
        more.push(response.statusCode);
      }
      expect(more.every((code) => code === 200)).toBe(true);

      // 201-е письмо за час: регистрация с нового IP и новой почты отклонена.
      const lettersBefore = mailer.sent.length;
      const email = newEmail();
      const over = await post(
        app,
        '/api/auth/register',
        { email, password: PASSWORD, consent: true },
        '10.22.0.1',
      );
      expect(over.statusCode).toBe(429);
      expect(over.json()).toEqual({ error: 'too_many_requests' });
      expect(mailer.sent.length).toBe(lettersBefore);
      const created = await database.db.select().from(users).where(eq(users.email, email));
      expect(created).toHaveLength(0);

      // Подсеть IPv6 тоже упирается в общий предел.
      const ipv6 = await post(
        app,
        '/api/auth/resend-verification',
        { email: newEmail() },
        '2001:db8:20::1',
      );
      expect(ipv6.statusCode).toBe(429);

      // Почти час спустя (окно открыто первым запросом, сдвиг считаем от него с запасом
      // в несколько минут на время самих запросов выше): предел ещё действует.
      shift = HOUR - 5 * 60_000;
      const stillLimited = await post(
        app,
        '/api/auth/request-password-reset',
        { email: newEmail() },
        '10.23.0.1',
      );
      expect(stillLimited.statusCode).toBe(429);

      // Через час с запасом: окно сменилось, письма снова принимаются.
      shift = HOUR + 5 * 60_000;
      const reopened = await post(
        app,
        '/api/auth/register',
        { email: newEmail(), password: PASSWORD, consent: true },
        '10.23.0.2',
      );
      expect(reopened.statusCode).toBe(200);
      expect(mailer.sent.length).toBe(lettersBefore + 1);
    },
  );
});
