import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { devLettersResponseSchema } from '@saas/shared';
import { buildApp } from '../src/app.ts';
import { ConfigError, loadConfig } from '../src/config.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { productionEnv } from './helpers/production-env.ts';

// TASK-020: маршрут разработки «последние письма» (письма из заглушки MemoryMailer).
// Включается настройкой DEV_LETTERS=true, по умолчанию выключен, при NODE_ENV=production
// не подключается.

const ORIGIN = 'https://cabinet.example.test';
const withCabinet = {
  DATABASE_URL: 'postgres://saas_app:pw@127.0.0.1:5432/saas',
  CABINET_URL: ORIGIN,
};

let opened: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

function newApp(devLetters: boolean) {
  const mailer = new MemoryMailer();
  const app = buildApp({
    cabinet: {
      url: ORIGIN,
      origins: [ORIGIN],
      serviceName: 'Тестовый сервис',
      mailer,
      ...(devLetters ? { devLetters: mailer } : {}),
    },
  });
  opened.push(app);
  return { app, mailer };
}

describe('loadConfig: DEV_LETTERS', () => {
  it('не задан: маршрут выключен', () => {
    expect(loadConfig(withCabinet).devLetters).toBe(false);
  });

  it('DEV_LETTERS=true: маршрут включён', () => {
    expect(loadConfig({ ...withCabinet, DEV_LETTERS: 'true' }).devLetters).toBe(true);
  });

  it('DEV_LETTERS=false: маршрут выключен', () => {
    expect(loadConfig({ ...withCabinet, DEV_LETTERS: 'false' }).devLetters).toBe(false);
  });

  it('DEV_LETTERS=true при NODE_ENV=production: маршрут не подключается', () => {
    // TASK-026: при NODE_ENV=production обязателен полный набор настроек боевого сервера.
    const config = loadConfig({ ...productionEnv, DEV_LETTERS: 'true' });
    expect(config.devLetters).toBe(false);
  });

  it('DEV_LETTERS=true при NODE_ENV=development: маршрут включён', () => {
    const config = loadConfig({ ...withCabinet, DEV_LETTERS: 'true', NODE_ENV: 'development' });
    expect(config.devLetters).toBe(true);
  });

  it.each(['yes', '1', 'TRUE'])('DEV_LETTERS=%s: ошибка с именем переменной', (value) => {
    expect(() => loadConfig({ ...withCabinet, DEV_LETTERS: value })).toThrow(ConfigError);
    expect(() => loadConfig({ ...withCabinet, DEV_LETTERS: value })).toThrow(/DEV_LETTERS/);
  });
});

describe('GET /api/dev/letters', () => {
  it('включён: письма заглушки, последние первыми, ответ по общей схеме, no-store', async () => {
    const { app, mailer } = newApp(true);
    await mailer.send({ to: 'a@example.test', subject: 'первое', text: 'текст 1' });
    await mailer.send({ to: 'b@example.test', subject: 'второе', text: 'текст 2' });

    const response = await app.inject({ method: 'GET', url: '/api/dev/letters' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = devLettersResponseSchema.parse(response.json());
    expect(body.letters.map((letter) => letter.subject)).toEqual(['второе', 'первое']);
    expect(body.letters[0]).toEqual({ to: 'b@example.test', subject: 'второе', text: 'текст 2' });
  });

  it('выключен (по умолчанию): 404', async () => {
    const { app, mailer } = newApp(false);
    await mailer.send({ to: 'a@example.test', subject: 'первое', text: 'текст 1' });

    const response = await app.inject({ method: 'GET', url: '/api/dev/letters' });

    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain('текст 1');
  });

  it('изменяющий запрос не принимается', async () => {
    const { app } = newApp(true);

    const response = await app.inject({
      method: 'DELETE',
      url: '/api/dev/letters',
      headers: { origin: ORIGIN },
    });

    expect(response.statusCode).toBe(404);
  });
});
