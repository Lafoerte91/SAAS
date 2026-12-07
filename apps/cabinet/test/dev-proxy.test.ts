import { describe, expect, it } from 'vitest';
import { devApiUrl, devProxyPaths } from '../dev-api-url.ts';

// TASK-013: прокси разработки и адрес сервера для него.

describe('devProxyPaths: какие адреса прокси пересылает в apps/api', () => {
  it("префикс '/api/' со слэшем на конце и /health", () => {
    // Почему со слэшем: ключ прокси Vite совпадает по началу пути,
    // без слэша адрес /apiX тоже ушёл бы на сервер.
    expect(devProxyPaths).toEqual(['/api/', '/health']);
  });
});

describe('devApiUrl: логин, пароль и пробелы', () => {
  it.each([
    'http://user_secret:pass_secret@127.0.0.1:3000',
    'http://user_secret@127.0.0.1:3000',
    'https://:pass_secret@api.example.test',
  ])('адрес с логином или паролем (%s) отклонён, значения нет в тексте ошибки', (value) => {
    let message = '';
    try {
      devApiUrl(value);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('CABINET_DEV_API_URL');
    expect(message).not.toContain('user_secret');
    expect(message).not.toContain('pass_secret');
  });

  it.each([' http://127.0.0.1:3000 ', '\thttp://127.0.0.1:3000\n', 'http://127.0.0.1:3000  '])(
    'пробелы по краям (%j) обрезаются',
    (value) => {
      expect(devApiUrl(value)).toBe('http://127.0.0.1:3000');
    },
  );
});
