import { describe, expect, it } from 'vitest';
import {
  privacyPolicyUrlSchema,
  privacyPolicyVersionSchema,
  publicSettingsResponseSchema,
  registerRequestSchema,
} from '../src/index.ts';

// tester, TASK-032: схемы согласия и политики сверх тестов developer.

const base = { email: 'user@example.test', password: 'пароль-не-короче-10' };

describe('tester-task-032: registerRequestSchema.consent', () => {
  it.each([
    ['0', 0],
    ['"yes"', 'yes'],
    ['"TRUE"', 'TRUE'],
    ['пустая строка', ''],
    ['объект', { value: true }],
    ['массив', [true]],
    ['new Boolean(true)', new Boolean(true)],
  ])('%s: отклоняется', (_l, consent) => {
    expect(registerRequestSchema.safeParse({ ...base, consent }).success).toBe(false);
  });

  it('лишние поля времени и редакции согласия отбрасываются', () => {
    const parsed = registerRequestSchema.parse({
      ...base,
      consent: true,
      privacyConsentAt: '2000-01-01T00:00:00Z',
      privacy_consent_at: '2000-01-01T00:00:00Z',
      privacyPolicyVersion: 'подделка',
      privacy_policy_version: 'подделка',
    });

    expect(Object.keys(parsed).sort()).toEqual(['consent', 'email', 'password']);
  });

  it('согласие не заменяет проверку почты и пароля', () => {
    expect(
      registerRequestSchema.safeParse({ email: 'не-почта', password: base.password, consent: true })
        .success,
    ).toBe(false);
    expect(
      registerRequestSchema.safeParse({ email: base.email, password: 'короткий', consent: true })
        .success,
    ).toBe(false);
  });
});

describe('tester-task-032: privacyPolicyUrlSchema', () => {
  it.each([
    'https://user@example.test/p',
    'https://:pass@example.test/p',
    'HTTP://example.test/p',
    'ftp://example.test/p',
    'file:///etc/passwd',
    'https://',
    '',
    '   ',
    'vbscript:msgbox(1)',
    'JAVASCRIPT:alert(1)',
    ' javascript:alert(1)',
  ])('%j: отклоняется', (value) => {
    expect(privacyPolicyUrlSchema.safeParse(value).success).toBe(false);
  });

  it.each([
    'https://example.test/privacy',
    'https://example.test/privacy?v=2026-12-09#section',
    'https://xn--80ak6aa92e.example.test/p',
    'https://example.test:8443/p',
  ])('%j: принимается', (value) => {
    expect(privacyPolicyUrlSchema.parse(value)).toBe(value);
  });

  it('"https:example.test" принимается: браузер откроет его как https://example.test/', () => {
    const parsed = privacyPolicyUrlSchema.parse('https:example.test');

    expect(new URL(parsed).href).toBe('https://example.test/');
  });

  it('пробелы по краям убираются', () => {
    expect(privacyPolicyUrlSchema.parse('  https://example.test/p  ')).toBe(
      'https://example.test/p',
    );
  });

  it('ровно 2000 символов принимается, 2001 нет', () => {
    const prefix = 'https://example.test/';
    const exact = `${prefix}${'a'.repeat(2000 - prefix.length)}`;

    expect(privacyPolicyUrlSchema.safeParse(exact).success).toBe(true);
    expect(privacyPolicyUrlSchema.safeParse(`${exact}a`).success).toBe(false);
  });

  it('перевод строки или табуляция внутри адреса: в принятом значении их нет', () => {
    // Парсер URL браузера и Node молча вырезает \t, \n, \r. Требование: такое значение
    // либо отклоняется, либо принятая строка не содержит управляющих символов.
    for (const value of [
      'https://exa\nmple.test/p',
      'https://example.test/p\r\nX: 1',
      'https://example.test/a\tb',
    ]) {
      const parsed = privacyPolicyUrlSchema.safeParse(value);
      if (parsed.success) {
        expect(parsed.data).not.toMatch(/[\r\n\t]/);
      }
    }
  });
});

describe('tester-task-032: privacyPolicyVersionSchema и ответ публичных настроек', () => {
  it('ровно 100 символов принимается, 101 нет, \\r отклоняется', () => {
    expect(privacyPolicyVersionSchema.safeParse('a'.repeat(100)).success).toBe(true);
    expect(privacyPolicyVersionSchema.safeParse('a'.repeat(101)).success).toBe(false);
    expect(privacyPolicyVersionSchema.safeParse('a\rb').success).toBe(false);
    expect(privacyPolicyVersionSchema.safeParse('   ').success).toBe(false);
  });

  it('ответ: лишние поля отбрасываются, отсутствие поля — ошибка', () => {
    const parsed = publicSettingsResponseSchema.parse({
      privacyPolicyUrl: null,
      privacyPolicyVersion: null,
      secret: 'x',
    });

    expect(Object.keys(parsed).sort()).toEqual(['privacyPolicyUrl', 'privacyPolicyVersion']);
    expect(publicSettingsResponseSchema.safeParse({ privacyPolicyUrl: null }).success).toBe(false);
  });

  it.each(['http://example.test/p', 'data:text/html,x', 'https://u:p@example.test/p'])(
    'ответ с адресом %j отклоняется целиком',
    (privacyPolicyUrl) => {
      expect(
        publicSettingsResponseSchema.safeParse({ privacyPolicyUrl, privacyPolicyVersion: null })
          .success,
      ).toBe(false);
    },
  );
});
