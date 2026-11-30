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
