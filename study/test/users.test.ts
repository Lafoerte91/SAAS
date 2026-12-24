import { beforeEach, describe, expect, it } from 'vitest';
import { addUserIfEmailFree, clearUsers, countUsers, findUserByEmail } from '../src/users.ts';
import { buildApp } from '../src/app.ts';

beforeEach(async () => {
  await clearUsers();
});

describe('хранилище пользователей', () => {
  it('свободная почта: возвращает номер, пользователя можно найти', async () => {
    const id = await addUserIfEmailFree('anna@example.test', 'хеш');
    expect(typeof id).toBe('number');
    expect(await findUserByEmail('anna@example.test')).toEqual({
      id,
      email: 'anna@example.test',
      passwordHash: 'хеш',
    });
    expect(await countUsers()).toBe(1);
  });

  it('занятая почта: undefined, второго пользователя нет', async () => {
    await addUserIfEmailFree('anna@example.test', 'хеш');
    expect(await addUserIfEmailFree('anna@example.test', 'другой-хеш')).toBeUndefined();
    expect(await countUsers()).toBe(1);
    expect((await findUserByEmail('anna@example.test'))?.passwordHash).toBe('хеш');
  });

  it('номера разные и растут: 1, 2', async () => {
    expect(await addUserIfEmailFree('a@example.test', 'хеш')).toBe(1);
    expect(await addUserIfEmailFree('b@example.test', 'хеш')).toBe(2);
  });

  it('неизвестная почта не находится', async () => {
    expect(await findUserByEmail('nobody@example.test')).toBeUndefined();
  });

  it('два одновременных добавления одной почты: добавится ровно одно', async () => {
    const results = await Promise.all([
      addUserIfEmailFree('anna@example.test', 'хеш-1'),
      addUserIfEmailFree('anna@example.test', 'хеш-2'),
    ]);
    expect(results.filter((id) => id !== undefined)).toHaveLength(1);
    expect(await countUsers()).toBe(1);
  });
});

describe('регистрация запоминает пользователя', () => {
  const good = { email: 'anna@example.test', password: '1234567890', consent: true };

  async function register(payload: object) {
    const app = buildApp();
    const response = await app.inject({ method: 'POST', url: '/auth/register', payload });
    await app.close();
    return response;
  }

  it('хорошие данные: пользователь появляется, почта в нижнем регистре', async () => {
    await register({ ...good, email: '  Anna@Example.TEST ' });
    expect(await findUserByEmail('anna@example.test')).toBeDefined();
    expect(await countUsers()).toBe(1);
  });

  it('вторая регистрация той же почты (в другом регистре): тот же ответ, пользователь один', async () => {
    const first = await register(good);
    const second = await register({ ...good, email: 'ANNA@example.test' });
    expect(second.statusCode).toBe(first.statusCode);
    expect(second.json()).toEqual(first.json());
    expect(await countUsers()).toBe(1);
  });

  it('плохие данные: пользователь не создаётся', async () => {
    await register({ ...good, password: '123' });
    expect(await countUsers()).toBe(0);
  });
});
