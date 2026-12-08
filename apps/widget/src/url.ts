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
