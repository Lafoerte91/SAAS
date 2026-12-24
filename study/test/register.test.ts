import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';

const good = { email: 'anna@example.test', password: '1234567890', consent: true };

async function register(payload?: unknown) {
  const app = buildApp();
  const response = await app.inject({ method: 'POST', url: '/auth/register', payload: payload as object });
  await app.close();
  return response;
}

describe('POST /auth/register', () => {
  it('хорошие данные: 200 и { status: "email_sent" }', async () => {
    const response = await register(good);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'email_sent' });
  });

  it.each([
    ['пароль короче 10 знаков', { ...good, password: '123' }],
    ['не почта', { ...good, email: 'не-почта' }],
    ['нет согласия', { ...good, consent: false }],
    ['нет поля согласия', { email: good.email, password: good.password }],
    ['пустой объект', {}],
  ])('%s: 400 и { error: "validation_error" }', async (_name, payload) => {
    const response = await register(payload);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'validation_error' });
  });

  it('запрос без тела: 400', async () => {
    const response = await register(undefined);
    expect(response.statusCode).toBe(400);
  });
});
