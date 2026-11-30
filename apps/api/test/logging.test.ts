import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { buildApp } from '../src/app.ts';
import { captureLogs } from './helpers/log-capture.ts';

// Похож на настоящий токен Telegram (число:строка), но выдуман для теста.
const FAKE_BOT_TOKEN = '123456789:AAFakeTokenForTests_only-123';

describe('журнал: включение и уровень', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('без уровня журнал выключен (так собирают приложение в тестах)', async () => {
    const logs = captureLogs();
    app = buildApp({ logStream: logs.stream });
    app.get('/boom', async () => {
      throw new Error('boom');
    });

    await app.inject({ method: 'GET', url: '/health' });
    await app.inject({ method: 'GET', url: '/boom' });

    expect(logs.lines).toHaveLength(0);
  });

  it('уровень info пишет строки о запросах', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });

    await app.inject({ method: 'GET', url: '/health' });

    expect(logs.text()).toContain('incoming request');
  });

  it('уровень warn не пишет строки уровня info', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'warn', logStream: logs.stream });

    await app.inject({ method: 'GET', url: '/health' });

    expect(logs.lines).toHaveLength(0);
  });
});

describe('журнал: тело запроса и ответа не пишется', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('ни тело запроса, ни тело ответа не попадают в журнал', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'trace', logStream: logs.stream });
    app.post('/echo', async () => ({ value: 'RESPONSE-BODY-MARKER' }));

    await app.inject({ method: 'POST', url: '/echo', payload: { note: 'REQUEST-BODY-MARKER' } });

    expect(logs.lines.length).toBeGreaterThan(0);
    expect(logs.text()).not.toContain('REQUEST-BODY-MARKER');
    expect(logs.text()).not.toContain('RESPONSE-BODY-MARKER');
  });
});

describe('журнал: секреты вырезаются', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  // Маршрут пишет заголовки в журнал под ключом headers: так проверяется сама вырезка
  // (redact), а не то, что Fastify по умолчанию не пишет заголовки.
  // Под ключами req и res заголовки отбрасывает сериализатор, до redact дело не доходит;
  // это проверяет отдельный тест «заголовки под ключами req и res».
  function appThatLogsHeaders() {
    const logs = captureLogs();
    const instance = buildApp({ logLevel: 'info', logStream: logs.stream });
    instance.get('/log-headers', async (request, reply) => {
      request.log.info({ headers: request.headers }, 'request headers');
      reply.header('set-cookie', 'session=SET-COOKIE-SECRET; HttpOnly');
      request.log.info({ headers: reply.getHeaders() }, 'response headers');
      return { ok: true };
    });
    return { instance, logs };
  }

  it('заголовок authorization', async () => {
    const { instance, logs } = appThatLogsHeaders();
    app = instance;

    await app.inject({
      method: 'GET',
      url: '/log-headers',
      headers: { authorization: 'Bearer AUTH-HEADER-SECRET' },
    });

    expect(logs.text()).toContain('request headers');
    expect(logs.text()).not.toContain('AUTH-HEADER-SECRET');
  });

  it('заголовок cookie', async () => {
    const { instance, logs } = appThatLogsHeaders();
    app = instance;

    await app.inject({
      method: 'GET',
      url: '/log-headers',
      headers: { cookie: 'session=COOKIE-HEADER-SECRET' },
    });

    expect(logs.text()).toContain('request headers');
    expect(logs.text()).not.toContain('COOKIE-HEADER-SECRET');
  });

  it('заголовок set-cookie', async () => {
    const { instance, logs } = appThatLogsHeaders();
    app = instance;

    await app.inject({ method: 'GET', url: '/log-headers' });

    expect(logs.text()).toContain('response headers');
    expect(logs.text()).not.toContain('SET-COOKIE-SECRET');
  });

  it.each(['password', 'token', 'secret'])(
    'поле %s (сверху и на один уровень вглубь)',
    async (field) => {
      const logs = captureLogs();
      app = buildApp({ logLevel: 'info', logStream: logs.stream });
      app.get('/log-field', async (request) => {
        request.log.info({ [field]: 'TOP-LEVEL-SECRET' }, 'top level');
        request.log.info({ user: { [field]: 'NESTED-SECRET' } }, 'nested');
        return { ok: true };
      });

      await app.inject({ method: 'GET', url: '/log-field' });

      expect(logs.text()).toContain('top level');
      expect(logs.text()).toContain('nested');
      expect(logs.text()).not.toContain('TOP-LEVEL-SECRET');
      expect(logs.text()).not.toContain('NESTED-SECRET');
    },
  );

  it('токен бота в адресе запроса /bot<токен>/', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });

    await app.inject({ method: 'POST', url: `/bot${FAKE_BOT_TOKEN}/webhook` });

    expect(logs.text()).toContain('/bot');
    expect(logs.text()).not.toContain(FAKE_BOT_TOKEN);
  });

  it('токен бота в тексте и стеке ошибки (адрес api.telegram.org/bot<токен>/)', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    app.get('/call-telegram', async () => {
      throw new Error(`request to https://api.telegram.org/bot${FAKE_BOT_TOKEN}/getMe failed`);
    });

    await app.inject({ method: 'GET', url: '/call-telegram' });

    expect(logs.text()).toContain('api.telegram.org/bot');
    expect(logs.text()).not.toContain(FAKE_BOT_TOKEN);
  });

  it('токен бота, где двоеточие закодировано как %3A', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    const encoded = FAKE_BOT_TOKEN.replace(':', '%3A');

    await app.inject({ method: 'POST', url: `/bot${encoded}/webhook` });

    expect(logs.text()).toContain('/bot');
    expect(logs.text()).not.toContain('AAFakeTokenForTests_only-123');
  });

  it.each(['Authorization', 'authorization', 'AUTHORIZATION'])(
    'tester: входящий заголовок %s вырезается',
    async (headerName) => {
      const { instance, logs } = appThatLogsHeaders();
      app = instance;

      await app.inject({
        method: 'GET',
        url: '/log-headers',
        headers: { [headerName]: 'Bearer CASE-AUTH-SECRET' },
      });

      expect(logs.text()).toContain('request headers');
      expect(logs.text()).not.toContain('CASE-AUTH-SECRET');
    },
  );

  it('tester: входящий заголовок Cookie с заглавной буквы вырезается', async () => {
    const { instance, logs } = appThatLogsHeaders();
    app = instance;

    await app.inject({
      method: 'GET',
      url: '/log-headers',
      headers: { Cookie: 'session=CASE-COOKIE-SECRET' },
    });

    expect(logs.text()).toContain('request headers');
    expect(logs.text()).not.toContain('CASE-COOKIE-SECRET');
  });

  it('tester: токен бота маскируется отдельно в поле message и в поле stack', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    app.get('/call-telegram', async () => {
      throw new Error(
        `request to https://api.telegram.org/bot${FAKE_BOT_TOKEN}/sendMessage failed`,
      );
    });

    await app.inject({ method: 'GET', url: '/call-telegram' });

    const errorEntry = logs.lines
      .map((line) =>
        z
          .looseObject({
            level: z.number(),
            err: z.object({ message: z.string(), stack: z.string() }).optional(),
          })
          .parse(JSON.parse(line)),
      )
      .find((entry) => entry.level === 50);
    expect(errorEntry?.err).toBeDefined();
    expect(errorEntry?.err?.message).toContain('api.telegram.org/bot[REDACTED]');
    expect(errorEntry?.err?.message).not.toContain(FAKE_BOT_TOKEN);
    expect(errorEntry?.err?.stack).toContain('api.telegram.org/bot[REDACTED]');
    expect(errorEntry?.err?.stack).not.toContain(FAKE_BOT_TOKEN);
    // Хвост токена после двоеточия тоже не должен остаться.
    expect(logs.text()).not.toContain('AAFakeTokenForTests_only-123');
  });

  it('tester: токен бота в ошибке 4xx (уровень info) тоже маскируется', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    app.get('/call-telegram', async () => {
      throw Object.assign(
        new Error(`Telegram said 401 for https://api.telegram.org/bot${FAKE_BOT_TOKEN}/getMe`),
        { statusCode: 401 },
      );
    });

    await app.inject({ method: 'GET', url: '/call-telegram' });

    expect(logs.text()).toContain('api.telegram.org/bot');
    expect(logs.text()).not.toContain(FAKE_BOT_TOKEN);
  });

  it('tester: несколько токенов в одной строке маскируются все', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    const second = '987654321:BBAnotherFakeToken_x';
    app.get('/two', async (request) => {
      request.log.info(`/bot${FAKE_BOT_TOKEN}/a and /bot${second}/b`);
      return { ok: true };
    });

    await app.inject({ method: 'GET', url: '/two' });

    expect(logs.text()).toContain('/bot[REDACTED]/a');
    expect(logs.text()).not.toContain(FAKE_BOT_TOKEN);
    expect(logs.text()).not.toContain(second);
  });

  it('адреса вроде /bots/list не портятся', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });

    await app.inject({ method: 'GET', url: '/bots/list' });

    expect(logs.text()).toContain('/bots/list');
  });
});

describe('журнал: что пишется под ключами req и res', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  // Под ключами req и res работают сериализаторы: о запросе пишутся только
  // метод, адрес, хост и адрес клиента, об ответе только код. Заголовки,
  // положенные под эти ключи, отбрасываются целиком, redact тут не участвует.
  it('заголовки под ключами req и res в журнал не попадают совсем', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    app.get('/nested', async (request) => {
      request.log.info({ req: { headers: request.headers } }, 'req headers');
      request.log.info({ res: { headers: { 'set-cookie': 'RES-COOKIE-SECRET' } } }, 'res headers');
      return { ok: true };
    });

    await app.inject({
      method: 'GET',
      url: '/nested',
      headers: { authorization: 'Bearer NESTED-AUTH-SECRET' },
    });

    const lines = logs.lines.filter((line) => line.includes('headers"'));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain('NESTED-AUTH-SECRET');
      expect(line).not.toContain('RES-COOKIE-SECRET');
      // Нет даже пометки [REDACTED]: значит, поле отбросил сериализатор, а не redact.
      expect(line).not.toContain('[REDACTED]');
    }
  });

  it('host и адрес клиента пишутся только строкой', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    app.get('/odd-req', async (request) => {
      // Похоже на запрос (есть method и url), но host и ip не строки.
      request.log.info(
        {
          req: {
            method: 'GET',
            url: '/x',
            host: { password: 'HOST-OBJECT-SECRET' },
            ip: { token: 'IP-OBJECT-SECRET' },
          },
        },
        'odd request',
      );
      return { ok: true };
    });

    await app.inject({ method: 'GET', url: '/odd-req' });

    const line = logs.lines.find((entry) => entry.includes('odd request'));
    expect(line).toBeDefined();
    const entry = z
      .looseObject({ req: z.record(z.string(), z.unknown()) })
      .parse(JSON.parse(line ?? ''));
    expect(entry.req).toEqual({ method: 'GET', url: '/x' });
  });

  it.each([
    { name: 'число', url: 12345 },
    { name: 'объект', url: { token: 'URL-OBJECT-SECRET' } },
    { name: 'null', url: null },
    { name: 'массив', url: ['URL-ARRAY-SECRET'] },
  ])('tester: url не строкой ($name): под req пустой объект', async ({ url }) => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    app.get('/odd-url', async (request) => {
      request.log.info(
        { req: { method: 'GET', url, host: 'HOST-MARKER', ip: '10.1.2.3' } },
        'odd url',
      );
      return { ok: true };
    });

    await app.inject({ method: 'GET', url: '/odd-url' });

    const line = logs.lines.find((entry) => entry.includes('odd url'));
    expect(line).toBeDefined();
    const entry = z
      .looseObject({ req: z.record(z.string(), z.unknown()) })
      .parse(JSON.parse(line ?? ''));
    expect(entry.req).toEqual({});
    expect(line).not.toContain('URL-OBJECT-SECRET');
    expect(line).not.toContain('URL-ARRAY-SECRET');
    expect(line).not.toContain('HOST-MARKER');
  });

  it('обычный запрос: host и адрес клиента на месте', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });

    await app.inject({ method: 'GET', url: '/health' });

    const line = logs.lines.find((entry) => entry.includes('incoming request'));
    const entry = z
      .looseObject({ req: z.object({ host: z.string(), remoteAddress: z.string() }) })
      .parse(JSON.parse(line ?? ''));
    expect(entry.req.host).toBe('localhost:80');
    expect(entry.req.remoteAddress).toBe('127.0.0.1');
  });
});

describe('журнал: строка параметров адреса не пишется', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it('значения token и password из адреса не попадают в журнал', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });

    await app.inject({ method: 'GET', url: '/health?token=QUERY_TOKEN_X&password=QUERY_PASS_Y' });

    expect(logs.text()).toContain('incoming request');
    expect(logs.text()).toContain('"url":"/health"');
    expect(logs.text()).not.toContain('QUERY_TOKEN_X');
    expect(logs.text()).not.toContain('QUERY_PASS_Y');
    expect(logs.text()).not.toContain('token=');
    expect(logs.text()).not.toContain('?');
  });

  it('метод и адрес без параметров в журнале остаются', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });

    await app.inject({ method: 'GET', url: '/bots/list?page=2' });

    expect(logs.text()).toContain('"method":"GET"');
    expect(logs.text()).toContain('"url":"/bots/list"');
    expect(logs.text()).not.toContain('page=2');
  });

  it('tester: адрес с параметрами и фрагментом: секрета нет ни в одной строке, включая завершение запроса', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'trace', logStream: logs.stream });

    const response = await app.inject({
      method: 'GET',
      url: '/health?reset_token=RESET_SECRET_Z#x',
    });

    expect(response.statusCode).toBe(200);
    // Обе записи о запросе на месте: проверяем их, а не пустой журнал.
    expect(logs.text()).toContain('incoming request');
    expect(logs.text()).toContain('request completed');
    for (const line of logs.lines) {
      expect(line).not.toContain('RESET_SECRET_Z');
      expect(line).not.toContain('reset_token');
    }
  });
});
