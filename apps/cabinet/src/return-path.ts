import type { Router } from 'vue-router';

// Куда вернуться после входа (параметр next в адресе страницы входа).
// Параметр приходит из адреса, то есть его может подставить кто угодно в ссылке.
// Поэтому только своя закрытая страница кабинета, иначе главная. Без этой проверки
// ссылка вида /login?next=//evil.example увела бы человека после входа на чужой сайт.
export function safeReturnPath(router: Router, next: unknown): string {
  const home = '/';
  if (typeof next !== 'string' || !looksLikeOwnPath(next)) {
    return home;
  }
  const resolved = router.resolve(next);
  // Только закрытые страницы: возврат на вход, регистрацию или ссылку из письма не нужен.
  if (resolved.meta.requiresAuth !== true || resolved.fullPath.startsWith('//')) {
    return home;
  }
  return resolved.fullPath;
}

// Путь на этом сайте: начинается с одной «/», без «\» (браузер считает её «/»)
// и без управляющих символов (табуляцию и перевод строки браузер выбрасывает из адреса).
function looksLikeOwnPath(path: string): boolean {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    return false;
  }
  return ![...path].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
}
