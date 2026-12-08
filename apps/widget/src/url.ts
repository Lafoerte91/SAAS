// Разбор адреса без исключения. Почему не URL.canParse: он есть только с Chrome 120 и
// Safari/iOS 17, а виджет должен работать в браузерах цели сборки (Safari/iOS 16.4,
// Chrome 111, vite.config.ts). new URL с try/catch работает везде.
export function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

// Адрес страницы без части после #. Почему: браузер эту часть на серверы не отправляет,
// а некоторые входы кладут в неё токены (#access_token=...). Виджет её тоже не хранит
// и не отправляет (security TASK-023, Л-1). Не адрес: строка как есть.
export function withoutFragment(value: string): string {
  const url = parseUrl(value);
  if (url === null) {
    return value;
  }
  url.hash = '';
  return url.href;
}
