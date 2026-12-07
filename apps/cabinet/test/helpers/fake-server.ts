import { vi } from 'vitest';

// Заглушка сервера для тестов кабинета: fetch подменяется функцией, которая отвечает
// по адресу запроса. Адрес без ответа: 404 not_found, как у настоящего сервера.

export type FakeReply = { status?: number; body?: unknown };
export type FakeHandler = (body: unknown) => FakeReply;

export type FakeRequest = { path: string; method: string; body: unknown; href: string };

export const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
export const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';

// Токен ссылки из письма: 43 символа base64url.
export const LINK_TOKEN = 'A'.repeat(20) + '_-' + 'b'.repeat(21);

export function meWith(currentAccountId: string, accountIds: string[] = [currentAccountId]) {
  const accounts = accountIds.map((accountId, index) => ({
    accountId,
    name: `Аккаунт ${index + 1}`,
    role: 'owner' as const,
  }));
  return {
    user: { id: '33333333-3333-4333-8333-333333333333', email: 'user@example.test' },
    accounts,
    currentAccount: accounts.find((account) => account.accountId === currentAccountId) ?? null,
  };
}

export const unauthorized: FakeReply = { status: 401, body: { error: 'unauthorized' } };

// handlers: ключ «МЕТОД путь», например 'POST /api/auth/login'.
// Возвращает список запросов: путь, метод, тело и адрес страницы в момент запроса.
export function fakeServer(handlers: Record<string, FakeHandler>): FakeRequest[] {
  const requests: FakeRequest[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      requests.push({ path, method, body, href: window.location.href });
      const handler = handlers[`${method} ${path}`];
      const reply = handler?.(body) ?? { status: 404, body: { error: 'not_found' } };
      return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 });
    }),
  );
  return requests;
}
