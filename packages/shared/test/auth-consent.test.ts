import { describe, expect, it } from 'vitest';
import {
  privacyPolicyUrlSchema,
  privacyPolicyVersionSchema,
  publicSettingsResponseSchema,
  registerRequestSchema,
} from '../src/index.ts';

// TASK-032: согласие с политикой обработки данных при регистрации.

const base = { email: 'user@example.test', password: 'пароль-не-короче-10' };

describe('registerRequestSchema: поле согласия', () => {
  it('consent: true принимается', () => {
    expect(registerRequestSchema.safeParse({ ...base, consent: true }).success).toBe(true);
  });

  it.each([
    ['нет поля', undefined],
    ['false', false],
    ['строка "true"', 'true'],
    ['число 1', 1],
    ['null', null],
  ])('%s: отклоняется', (_name, consent) => {
    const body = consent === undefined ? base : { ...base, consent };
    expect(registerRequestSchema.safeParse(body).success).toBe(false);
  });

  it('редакция политики из запроса отбрасывается: её берёт сервер из настроек', () => {
    const parsed = registerRequestSchema.parse({ ...base, consent: true, policyVersion: 'чужая' });
    expect(parsed).not.toHaveProperty('policyVersion');
  });
});

describe('адрес и редакция политики', () => {
  it('адрес https принимается', () => {
    expect(privacyPolicyUrlSchema.parse('https://example.test/privacy')).toBe(
      'https://example.test/privacy',
    );
  });

  it.each([
    'http://example.test/privacy',
    'javascript:alert(1)',
    'data:text/html,x',
    '//example.test/privacy',
    'example.test/privacy',
    'https://user:pass@example.test/privacy',
    `https://example.test/${'a'.repeat(2000)}`,
  ])('%s: отклоняется', (value) => {
    expect(privacyPolicyUrlSchema.safeParse(value).success).toBe(false);
  });

  it('редакция: строка до 100 символов без переводов строки', () => {
    expect(privacyPolicyVersionSchema.parse(' 2026-12-09 ')).toBe('2026-12-09');
    expect(privacyPolicyVersionSchema.safeParse('').success).toBe(false);
    expect(privacyPolicyVersionSchema.safeParse('я'.repeat(101)).success).toBe(false);
    expect(privacyPolicyVersionSchema.safeParse('a\nb').success).toBe(false);
  });

  it('ответ публичных настроек: адрес только https или null', () => {
    expect(
      publicSettingsResponseSchema.safeParse({
        privacyPolicyUrl: 'https://example.test/privacy',
        privacyPolicyVersion: '2026-12-09',
      }).success,
    ).toBe(true);
    expect(
      publicSettingsResponseSchema.safeParse({ privacyPolicyUrl: null, privacyPolicyVersion: null })
        .success,
    ).toBe(true);
    expect(
      publicSettingsResponseSchema.safeParse({
        privacyPolicyUrl: 'javascript:alert(1)',
        privacyPolicyVersion: null,
      }).success,
    ).toBe(false);
  });
});
