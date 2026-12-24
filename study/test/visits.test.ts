import { beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { clearSessions } from '../src/sessions.ts';
import { clearUsers } from '../src/users.ts';
import { countVisits } from '../src/visits.ts';

const anna = { email: 'anna@example.test', password: 'мой-пароль-123' };
const ORIGIN = 'https://shop.example.test';

beforeEach(async () => {
  await clearUsers();
  clearSessions();
});

// Анна регистрируется, входит и добавляет сайт shop.example.test. Возвращаем его ключ и номер.
async function annaWithSite(app: ReturnType<typeof buildApp>) {
  await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { ...anna, consent: true },
  });
  const login = await app.inject({ method: 'POST', url: '/auth/login', payload: anna });
  const token = String(login.headers['set-cookie']).match(/session=([^;]+)/)?.[1];
  const site = await app.inject({
    method: 'POST',
    url: '/sites',
    headers: { cookie: `session=${token}` },
    payload: { domain: 'shop.example.test' },
  });
  return site.json() as { id: number; siteKey: string };
}

function visit(
  app: ReturnType<typeof buildApp>,
  siteKey: string,
  options: { origin?: string; payload?: unknown } = {},
) {
  return app.inject({
    method: 'POST',
    url: `/widget/${siteKey}/visits`,
    headers: options.origin === undefined ? {} : { origin: options.origin },
    payload: options.payload ?? { platform: 'telegram' },
  });
}

describe('POST /widget/:siteKey/visits', () => {
  it('верный ключ и Origin сайта: 201 и код из 16 символов', async () => {
    const app = buildApp();
    const site = await annaWithSite(app);
    const response = await visit(app, site.siteKey, { origin: ORIGIN });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ code: expect.stringMatching(/^[A-Za-z0-9]{16}$/) });
    expect(await countVisits(site.id)).toBe(1);
  });

  it('сессия не нужна: заголовка cookie в запросе нет', async () => {
    const app = buildApp();
    const site = await annaWithSite(app);
    const response = await visit(app, site.siteKey, { origin: ORIGIN });
    expect(response.statusCode).toBe(201);
  });

  it('ответ разрешён только странице-отправителю: Allow-Origin ровно её Origin, не *', async () => {
    const app = buildApp();
    const site = await annaWithSite(app);
    const response = await visit(app, site.siteKey, { origin: ORIGIN });
    expect(response.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(response.headers['vary']).toBe('Origin');
  });

  it('поддомен сайта: 201', async () => {
    const app = buildApp();
    const site = await annaWithSite(app);
    const response = await visit(app, site.siteKey, { origin: 'https://blog.shop.example.test' });
    expect(response.statusCode).toBe(201);
  });

  it('чужой Origin: 403, визит не записан', async () => {
    const app = buildApp();
    const site = await annaWithSite(app);
    for (const origin of ['https://evil.test', 'https://evilshop.example.test']) {
      const response = await visit(app, site.siteKey, { origin });
      expect(response.statusCode, origin).toBe(403);
      expect(response.json()).toEqual({ error: 'forbidden_origin' });
    }
    expect(await countVisits(site.id)).toBe(0);
  });

  it('Origin нет совсем: 403', async () => {
    const app = buildApp();
    const site = await annaWithSite(app);
    const response = await visit(app, site.siteKey);
    expect(response.statusCode).toBe(403);
  });

  it('неизвестный ключ и ключ неверного вида: одинаковый 404', async () => {
    const app = buildApp();
    await annaWithSite(app);
    const unknown = await visit(app, 'A'.repeat(24), { origin: ORIGIN });
    const garbage = await visit(app, 'abc', { origin: ORIGIN });
    expect(unknown.statusCode).toBe(404);
    expect(garbage.statusCode).toBe(404);
    expect(unknown.json()).toEqual(garbage.json());
  });

  it('плохое тело (мессенджер не из списка, слишком длинная метка, не адрес): 400', async () => {
    const app = buildApp();
    const site = await annaWithSite(app);
    const bad = [
      { platform: 'whatsapp' },
      { platform: 'telegram', utmSource: 'x'.repeat(201) },
      { platform: 'telegram', pageUrl: 'не адрес' },
      {},
    ];
    for (const payload of bad) {
      const response = await visit(app, site.siteKey, { origin: ORIGIN, payload });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(await countVisits(site.id)).toBe(0);
  });

  it('два визита: коды разные', async () => {
    const app = buildApp();
    const site = await annaWithSite(app);
    const a = (await visit(app, site.siteKey, { origin: ORIGIN })).json();
    const b = (await visit(app, site.siteKey, { origin: ORIGIN })).json();
    expect(a.code).not.toBe(b.code);
  });
});
