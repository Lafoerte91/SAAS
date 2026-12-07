import { describe, expect, it } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import { createAppRouter } from '../src/router.ts';
import { safeReturnPath } from '../src/return-path.ts';

// TASK-020: после входа возврат только на свою закрытую страницу кабинета.

const router = createAppRouter(createMemoryHistory());

describe('safeReturnPath', () => {
  it('своя закрытая страница: её адрес', () => {
    expect(safeReturnPath(router, '/')).toBe('/');
    expect(safeReturnPath(router, '/?tab=1')).toBe('/?tab=1');
  });

  it.each([
    ['//evil.example', 'адрес другого сайта без схемы'],
    ['///evil.example', 'три косые'],
    ['/\\evil.example', 'обратная косая'],
    ['\\\\evil.example', 'две обратные косые'],
    ['https://evil.example/', 'полный адрес'],
    ['javascript:alert(1)', 'javascript:'],
    [' /', 'пробел в начале'],
    ['/\t/evil.example', 'табуляция'],
    ['/\n/evil.example', 'перевод строки'],
    ['', 'пустая строка'],
    ['evil', 'без косой в начале'],
  ])('%j (%s): на главную', (next) => {
    expect(safeReturnPath(router, next)).toBe('/');
  });

  it.each([
    ['/net-takoy-stranicy', 'неизвестная страница'],
    ['/login', 'страница входа'],
    ['/verify-email', 'открытая страница'],
  ])('%s (%s): на главную', (next) => {
    expect(safeReturnPath(router, next)).toBe('/');
  });

  it.each([undefined, null, 42, ['/'], { path: '/' }])('не строка (%j): на главную', (next) => {
    expect(safeReturnPath(router, next)).toBe('/');
  });
});
