import { linkTokenSchema } from '@saas/shared';
import type { RouteLocationNormalizedLoaded, Router } from 'vue-router';

// Токен из ссылки письма: /verify-email#token=… и /reset-password#token=… (TASK-019).
// Токен стоит после #: эту часть адреса браузер не отправляет на сервер.

// Токен из части адреса после #. Нет или не того вида: null.
export function tokenFromHash(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, '')).get('token');
  return linkTokenSchema.safeParse(token).success ? token : null;
}

// Прочитать токен и сразу убрать его из адреса страницы. Почему сразу: адрес с токеном
// остался бы в истории браузера, и любой, кто откроет её, мог бы воспользоваться ссылкой.
// Почему router.replace, а не window.history.replaceState напрямую: router.replace сам
// вызывает history.replaceState, а прямой вызов разошёлся бы с маршрутизатором,
// и при следующем переходе он записал бы прежний адрес с токеном обратно в историю.
export async function takeTokenFromAddress(
  router: Router,
  route: RouteLocationNormalizedLoaded,
): Promise<string | null> {
  const token = tokenFromHash(route.hash);
  if (route.hash !== '') {
    await router.replace({ path: route.path, query: route.query });
  }
  return token;
}
