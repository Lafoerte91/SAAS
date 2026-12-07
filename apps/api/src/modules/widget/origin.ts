// Проверка заголовка Origin запросов скрипта виджета (ТЗ 6.2 и 11, TASK-022).
// Скрипт работает только на домене сайта и его поддоменах.
//
// Решения:
// - только https://. Почему: ТЗ 11 «только HTTPS»; страница по http может быть подменена
//   по дороге, и чужой код на ней ходил бы к нам от имени сайта. Сайты на http не поддерживаются.
// - порт только стандартный (в Origin его нет). Почему: на другом порту того же хоста может
//   работать чужая программа.
// - Origin это не защита от подделки: программа (не браузер) пришлёт любой заголовок.
//   Проверка не даёт чужим сайтам слать события из браузеров своих посетителей
//   и читать ответы; от прямых запросов защищает ограничение частоты.

// Длина Origin с запасом: схема и имя хоста до 253 символов.
const MAX_ORIGIN_LENGTH = 300;

// Имя хоста из Origin вида https://хост или undefined, если Origin не такой.
// Сравнение с url.origin отсекает путь, логин, порт 443, заглавные буквы, точку в конце
// и пробелы: браузер присылает Origin ровно в виде url.origin, а всё другое не от браузера.
export function originHost(origin: string | undefined): string | undefined {
  if (origin === undefined || origin.length > MAX_ORIGIN_LENGTH || !URL.canParse(origin)) {
    return undefined;
  }
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.port !== '' || url.origin !== origin) {
    return undefined;
  }
  // Точка в конце (site.ru.) url.origin сохраняет; домен сайта хранится без неё.
  if (url.hostname.endsWith('.')) {
    return undefined;
  }
  return url.hostname;
}

// Origin с домена сайта или его поддомена. Поддомен по границе точки: для site.ru
// подходит shop.site.ru, но не evilsite.ru. Домен сайта уже в нижнем регистре и punycode
// (siteDomainSchema), браузер присылает хост так же.
export function originAllowedForDomain(origin: string | undefined, domain: string): boolean {
  const host = originHost(origin);
  if (host === undefined) {
    return false;
  }
  return host === domain || host.endsWith(`.${domain}`);
}
