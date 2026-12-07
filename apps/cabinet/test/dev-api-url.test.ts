import { describe, expect, it } from 'vitest';
import { devApiUrl } from '../dev-api-url.ts';

describe('devApiUrl: адрес сервера для прокси режима разработки', () => {
  it('переменная не задана: сервер apps/api по умолчанию', () => {
    expect(devApiUrl(undefined)).toBe('http://127.0.0.1:3000');
  });

  it('пустая строка (как в .env.example): адрес по умолчанию', () => {
    expect(devApiUrl('')).toBe('http://127.0.0.1:3000');
  });

  it('задан адрес http: берётся он', () => {
    expect(devApiUrl('http://localhost:4000')).toBe('http://localhost:4000');
  });

  it('не адрес: ошибка с именем переменной, без значения', () => {
    expect(() => devApiUrl('не-адрес-secret')).toThrow('CABINET_DEV_API_URL');
    expect(() => devApiUrl('не-адрес-secret')).not.toThrow('secret');
  });

  it('протокол не http и не https: ошибка', () => {
    expect(() => devApiUrl('file:///etc/passwd')).toThrow('CABINET_DEV_API_URL');
  });
});

// Достаёт текст ошибки, чтобы проверить, что значения переменной в нём нет.
function errorMessage(value: string): string {
  try {
    devApiUrl(value);
  } catch (error) {
    if (error instanceof Error) {
      return error.message;
    }
    throw error;
  }
  throw new Error('ожидалась ошибка');
}

describe('devApiUrl: неверные значения (tester)', () => {
  it('задан адрес https: берётся он', () => {
    expect(devApiUrl('https://api.example.test')).toBe('https://api.example.test');
  });

  it.each([
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'javascript://example.test/%0Aalert(1)',
    'file:///etc/passwd',
    'file://C:/Windows/win.ini',
    'ftp://127.0.0.1:21',
    'ws://127.0.0.1:3000',
    'data:text/html,<script>alert(1)</script>',
  ])('протокол не http/https (%s): ошибка', (value) => {
    expect(() => devApiUrl(value)).toThrow('CABINET_DEV_API_URL');
  });

  it.each([' ', '   ', '\t', '\n'])(
    'только пробелы (%j): ошибка, а не адрес по умолчанию молча',
    (value) => {
      expect(() => devApiUrl(value)).toThrow('CABINET_DEV_API_URL');
    },
  );

  it('адрес с пробелами по краям: пробелы обрезаются (TASK-013)', () => {
    // Было «либо ошибка, либо адрес http»; TASK-013 задала правило: пробелы обрезаются.
    expect(devApiUrl(' http://127.0.0.1:3000 ')).toBe('http://127.0.0.1:3000');
  });

  it('http:// без хоста: ошибка', () => {
    expect(() => devApiUrl('http://')).toThrow('CABINET_DEV_API_URL');
  });

  it('адрес http с логином и паролем: отклонён, логина и пароля нет в тексте ошибки (TASK-013)', () => {
    // Было «если отклонён»; TASK-013 задала правило: такой адрес отклоняется всегда.
    const message = errorMessage('http://user_secret:pass_secret@127.0.0.1:3000');
    expect(message).toContain('CABINET_DEV_API_URL');
    expect(message).not.toContain('user_secret');
    expect(message).not.toContain('pass_secret');
  });

  it('неверный адрес с логином и паролем: ошибка, логина и пароля нет в тексте', () => {
    const message = errorMessage('ftp://user_secret:pass_secret@127.0.0.1:21');
    expect(message).toContain('CABINET_DEV_API_URL');
    expect(message).not.toContain('user_secret');
    expect(message).not.toContain('pass_secret');
  });

  it.each([
    'javascript:secret_token_123',
    'file:///secret_token_123',
    'не-адрес secret_token_123',
    'javascript://user_secret_token_123:p@host/',
  ])('значение (%s) не попадает в текст ошибки', (value) => {
    const message = errorMessage(value);
    expect(message).toContain('CABINET_DEV_API_URL');
    expect(message).not.toContain(value);
    expect(message).not.toContain('secret_token_123');
  });
});
