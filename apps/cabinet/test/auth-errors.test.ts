import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ApiError, apiRequest, errorText } from '../src/api/client.ts';

// TASK-020: тексты ошибок входа свои, по коду ответа сервера. Текст сервера не показывается.

afterEach(() => {
  vi.unstubAllGlobals();
});

async function messageFor(status: number, body: unknown): Promise<string> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );
  try {
    await apiRequest('/api/me', z.object({}));
  } catch (error) {
    return errorText(error);
  }
  throw new Error('ожидалась ошибка');
}

describe('тексты ошибок входа', () => {
  it.each([
    [401, 'invalid_credentials', 'Неверная почта или пароль.'],
    [401, 'unauthorized', 'Войдите в кабинет.'],
    [
      403,
      'email_not_verified',
      'Почта не подтверждена. Откройте ссылку из письма или запросите новое письмо.',
    ],
    [403, 'forbidden', 'Нет доступа.'],
    [403, 'forbidden_origin', 'Сервер отклонил запрос. Обновите страницу и попробуйте ещё раз.'],
    [429, 'too_many_requests', 'Слишком много попыток. Подождите немного и попробуйте снова.'],
    [400, 'invalid_token', 'Ссылка недействительна или устарела. Запросите новую.'],
  ])('%i %s: свой текст', async (status, code, text) => {
    expect(await messageFor(status, { error: code })).toBe(text);
  });

  it.each([
    [401, 'Войдите в кабинет.'],
    [403, 'Нет доступа.'],
    [429, 'Слишком много попыток. Подождите немного и попробуйте снова.'],
  ])('%i с неизвестным кодом или без тела: текст по коду ответа', async (status, text) => {
    expect(await messageFor(status, { error: '<b>server_text</b>' })).toBe(text);
    expect(await messageFor(status, 'не JSON-объект')).toBe(text);
  });

  it('текст сервера не попадает в сообщение', async () => {
    const text = await messageFor(401, { error: 'invalid_credentials', message: 'server_secret' });
    expect(text).not.toContain('server_secret');
  });

  it('errorText для не-ApiError: общий текст, текст исключения не показывается', () => {
    expect(errorText(new Error('internal_detail'))).toBe('Что-то пошло не так. Попробуйте позже.');
    expect(errorText('строка')).toBe('Что-то пошло не так. Попробуйте позже.');
  });

  it('errorText для ApiError: его текст', () => {
    expect(errorText(new ApiError('network', 'наш текст', null, null))).toBe('наш текст');
  });
});
