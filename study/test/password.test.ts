import { beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { hashPassword, verifyPassword } from '../src/password.ts';
import { clearUsers, findUserByEmail } from '../src/users.ts';

describe('хеш пароля', () => {
  it('хеш не равен паролю и начинается с $argon2id$', async () => {
    const hash = await hashPassword('мой-пароль-123');
    expect(hash).not.toBe('мой-пароль-123');
    expect(hash.startsWith('$argon2id$')).toBe(true);
  });

  it('один пароль даёт разные хеши (в хеш подмешана случайная «соль»)', async () => {
    const first = await hashPassword('мой-пароль-123');
    const second = await hashPassword('мой-пароль-123');
    expect(first).not.toBe(second);
  });

  it('верный пароль проходит проверку, неверный нет', async () => {
    const hash = await hashPassword('мой-пароль-123');
    expect(await verifyPassword(hash, 'мой-пароль-123')).toBe(true);
    expect(await verifyPassword(hash, 'другой-пароль-1')).toBe(false);
  });
});

describe('регистрация хранит хеш, а не пароль', () => {
  beforeEach(async () => {
    await clearUsers();
  });

  it('в хранилище лежит хеш, который подходит к паролю', async () => {
    const app = buildApp();
    await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email: 'anna@example.test', password: 'мой-пароль-123', consent: true },
    });
    await app.close();

    const user = await findUserByEmail('anna@example.test');
    expect(user?.passwordHash).not.toContain('мой-пароль-123');
    expect(await verifyPassword(user?.passwordHash ?? '', 'мой-пароль-123')).toBe(true);
  });
});
