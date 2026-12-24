import { beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { clearSessions } from '../src/sessions.ts';
import { clearUsers } from '../src/users.ts';

const account = { email: 'anna@example.test', password: 'мой-пароль-123' };

beforeEach(async () => {
  await clearUsers();
  clearSessions();
});

async function registerAnna() {
  const app = buildApp();
  await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { ...account, consent: true },
  });
  return app;
}

function login(app: ReturnType<typeof buildApp>, payload: object) {
  return app.inject({ method: 'POST', url: '/auth/login', payload });
}

function tokenOf(setCookie: unknown): string | undefined {
  return String(setCookie).match(/session=([^;]+)/)?.[1];
}

describe('POST /auth/login', () => {
  it('верные почта и пароль: 200, cookie session с защитными признаками', async () => {
    const app = await registerAnna();
    const response = await login(app, account);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    const cookie = String(response.headers['set-cookie']);
    expect(cookie).toMatch(/^session=[A-Za-z0-9_-]{43};/);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Max-Age=2592000');
    await app.close();
  });

  it('почта в другом регистре и с пробелами: вход проходит', async () => {
    const app = await registerAnna();
    const response = await login(app, { ...account, email: '  ANNA@Example.TEST ' });
    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it('неверный пароль: 401 invalid_credentials, cookie нет', async () => {
    const app = await registerAnna();
    const response = await login(app, { ...account, password: 'не-тот-пароль-1' });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'invalid_credentials' });
    expect(response.headers['set-cookie']).toBeUndefined();
    await app.close();
  });

  it('нет такой почты: тот же ответ, что и при неверном пароле', async () => {
    const app = await registerAnna();
    const wrongPassword = await login(app, { ...account, password: 'не-тот-пароль-1' });
    const noSuchEmail = await login(app, { ...account, email: 'nobody@example.test' });

    expect(noSuchEmail.statusCode).toBe(wrongPassword.statusCode);
    expect(noSuchEmail.json()).toEqual(wrongPassword.json());
    expect(noSuchEmail.headers['set-cookie']).toBeUndefined();
    await app.close();
  });

  it.each([
    ['нет пароля', { email: account.email }],
    ['не почта', { email: 'не-почта', password: 'x' }],
    ['пустой объект', {}],
  ])('%s: 400 validation_error', async (_name, payload) => {
    const app = buildApp();
    const response = await login(app, payload);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'validation_error' });
    await app.close();
  });

  it('каждый вход выдаёт новый токен', async () => {
    const app = await registerAnna();
    const first = tokenOf((await login(app, account)).headers['set-cookie']);
    const second = tokenOf((await login(app, account)).headers['set-cookie']);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first).not.toBe(second);
    await app.close();
  });
});

describe('GET /me', () => {
  it('с cookie после входа: 200 и почта', async () => {
    const app = await registerAnna();
    const token = tokenOf((await login(app, account)).headers['set-cookie']);

    const response = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie: `theme=dark; session=${token}; other=1` },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ email: 'anna@example.test' });
    await app.close();
  });

  it('без cookie: 401 not_authenticated', async () => {
    const app = buildApp();
    const response = await app.inject({ method: 'GET', url: '/me' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'not_authenticated' });
    await app.close();
  });

  it('выдуманный токен: 401', async () => {
    const app = await registerAnna();
    const response = await app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie: 'session=выдуманный-токен' },
    });
    expect(response.statusCode).toBe(401);
    await app.close();
  });
});
