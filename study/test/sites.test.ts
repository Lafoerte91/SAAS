import { beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { clearSessions } from '../src/sessions.ts';
import { clearUsers } from '../src/users.ts';

const anna = { email: 'anna@example.test', password: 'мой-пароль-123' };
const boris = { email: 'boris@example.test', password: 'другой-пароль-456' };

beforeEach(async () => {
  await clearUsers();
  clearSessions();
});

// Регистрируем человека, входим и возвращаем заголовок Cookie для следующих запросов.
async function loginAs(app: ReturnType<typeof buildApp>, account: typeof anna) {
  await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { ...account, consent: true },
  });
  const response = await app.inject({ method: 'POST', url: '/auth/login', payload: account });
  const token = String(response.headers['set-cookie']).match(/session=([^;]+)/)?.[1];
  return { cookie: `session=${token}` };
}

function addSite(app: ReturnType<typeof buildApp>, cookie: string, domain: string) {
  return app.inject({ method: 'POST', url: '/sites', headers: { cookie }, payload: { domain } });
}

describe('POST /sites', () => {
  it('без входа: 401', async () => {
    const app = buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/sites',
      payload: { domain: 'shop.example.test' },
    });
    expect(response.statusCode).toBe(401);
  });

  it('хороший домен: 201, номер, домен и ключ из 24 символов', async () => {
    const app = buildApp();
    const { cookie } = await loginAs(app, anna);
    const response = await addSite(app, cookie, 'Shop.Example.test');
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({
      id: expect.any(Number),
      domain: 'shop.example.test',
      siteKey: expect.stringMatching(/^[A-Za-z0-9]{24}$/),
    });
  });

  it('плохой домен (адрес с http://, путь, пусто): 400', async () => {
    const app = buildApp();
    const { cookie } = await loginAs(app, anna);
    for (const domain of ['https://shop.example.test', 'shop.example.test/page', '', 'localhost']) {
      const response = await addSite(app, cookie, domain);
      expect(response.statusCode, domain).toBe(400);
    }
  });

  it('тот же домен второй раз: 409', async () => {
    const app = buildApp();
    const { cookie } = await loginAs(app, anna);
    await addSite(app, cookie, 'shop.example.test');
    const response = await addSite(app, cookie, 'shop.example.test');
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'domain_taken' });
  });

  it('хозяина в теле запроса нет: чужой user_id в теле ничего не меняет', async () => {
    const app = buildApp();
    const { cookie } = await loginAs(app, anna);
    await app.inject({
      method: 'POST',
      url: '/sites',
      headers: { cookie },
      payload: { domain: 'shop.example.test', userId: 999, user_id: 999 },
    });
    const list = await app.inject({ method: 'GET', url: '/sites', headers: { cookie } });
    expect(list.json().sites).toHaveLength(1);
  });

  it('у каждого сайта свой ключ', async () => {
    const app = buildApp();
    const { cookie } = await loginAs(app, anna);
    const a = (await addSite(app, cookie, 'one.example.test')).json();
    const b = (await addSite(app, cookie, 'two.example.test')).json();
    expect(a.siteKey).not.toBe(b.siteKey);
  });
});

describe('GET /sites', () => {
  it('без входа: 401', async () => {
    const response = await buildApp().inject({ method: 'GET', url: '/sites' });
    expect(response.statusCode).toBe(401);
  });

  it('человек видит только свои сайты', async () => {
    const app = buildApp();
    const a = await loginAs(app, anna);
    const b = await loginAs(app, boris);
    await addSite(app, a.cookie, 'anna.example.test');
    await addSite(app, b.cookie, 'boris.example.test');

    const list = await app.inject({ method: 'GET', url: '/sites', headers: { cookie: a.cookie } });
    expect(list.statusCode).toBe(200);
    expect(list.json().sites.map((site: { domain: string }) => site.domain)).toEqual([
      'anna.example.test',
    ]);
  });

  it('один и тот же домен у двух людей: можно', async () => {
    const app = buildApp();
    const a = await loginAs(app, anna);
    const b = await loginAs(app, boris);
    expect((await addSite(app, a.cookie, 'same.example.test')).statusCode).toBe(201);
    expect((await addSite(app, b.cookie, 'same.example.test')).statusCode).toBe(201);
  });
});

describe('GET /sites/:siteId', () => {
  it('свой сайт: 200', async () => {
    const app = buildApp();
    const { cookie } = await loginAs(app, anna);
    const created = (await addSite(app, cookie, 'shop.example.test')).json();
    const response = await app.inject({
      method: 'GET',
      url: `/sites/${created.id}`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(created);
  });

  it('чужой сайт: 404, как будто его нет вовсе', async () => {
    const app = buildApp();
    const a = await loginAs(app, anna);
    const b = await loginAs(app, boris);
    const annaSite = (await addSite(app, a.cookie, 'anna.example.test')).json();
    const response = await app.inject({
      method: 'GET',
      url: `/sites/${annaSite.id}`,
      headers: { cookie: b.cookie },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
  });

  it('несуществующий номер и мусор вместо номера: 404', async () => {
    const app = buildApp();
    const { cookie } = await loginAs(app, anna);
    for (const id of ['99999', 'abc', '1;drop']) {
      const response = await app.inject({ method: 'GET', url: `/sites/${id}`, headers: { cookie } });
      expect(response.statusCode, id).toBe(404);
    }
  });

  it('без входа: 401', async () => {
    const response = await buildApp().inject({ method: 'GET', url: '/sites/1' });
    expect(response.statusCode).toBe(401);
  });
});
