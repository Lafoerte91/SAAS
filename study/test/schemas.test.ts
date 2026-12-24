import { describe, expect, it } from 'vitest';
import { registerSchema } from '../src/schemas.ts';

const good = { email: 'anna@example.test', password: '1234567890', consent: true };

describe('registerSchema', () => {
  it('хорошие данные проходят', () => {
    expect(registerSchema.parse(good)).toEqual(good);
  });

  it('почта: пробелы по краям убираются, буквы становятся строчными', () => {
    const parsed = registerSchema.parse({ ...good, email: '  Anna@Example.TEST ' });
    expect(parsed.email).toBe('anna@example.test');
  });

  it.each(['не-почта', '', 'anna@', `${'a'.repeat(250)}@x.test`])('почта %s отклоняется', (email) => {
    expect(registerSchema.safeParse({ ...good, email }).success).toBe(false);
  });

  it('пароль: 10 знаков можно, 9 нельзя', () => {
    expect(registerSchema.safeParse({ ...good, password: '123456789' }).success).toBe(false);
    expect(registerSchema.safeParse({ ...good, password: '1234567890' }).success).toBe(true);
  });

  it('пароль: 256 знаков можно, 257 нельзя', () => {
    expect(registerSchema.safeParse({ ...good, password: 'я'.repeat(256) }).success).toBe(true);
    expect(registerSchema.safeParse({ ...good, password: 'я'.repeat(257) }).success).toBe(false);
  });

  it.each([false, 'true', 1, null, undefined])('согласие %s отклоняется', (consent) => {
    expect(registerSchema.safeParse({ ...good, consent }).success).toBe(false);
  });

  it('лишние поля отбрасываются', () => {
    const parsed = registerSchema.parse({ ...good, role: 'admin' });
    expect(Object.keys(parsed).sort()).toEqual(['consent', 'email', 'password']);
  });
});
