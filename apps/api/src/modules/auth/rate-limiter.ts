import { isIPv4, isIPv6 } from 'node:net';

// Ограничение частоты (ТЗ 6.1 и 11): не больше limit событий по одному ключу
// (IP или почта) за окно windowMs. Окно фиксированное: начинается с первого события.
//
// Почему счётчики в памяти процесса, а не в базе: сервер один процесс, а так не нужны
// новая таблица, права на неё и очистка. Цена: при перезапуске счётчики обнуляются,
// а при нескольких процессах у каждого свои. Если процессов станет больше одного,
// счётчики нужно перенести в базу.
//
// Память ограничена maxKeys записями: при переполнении удаляются записи с самым ранним
// началом окна (истёкшие среди них первые). Известный предел: тот, кто пришлёт больше
// maxKeys разных ключей за окно (много подсетей или почт, каждая в пределах своего IP),
// сбросит чужие счётчики.

export type RateLimit = { limit: number; windowMs: number; maxKeys?: number };

type Counter = { count: number; windowStart: number };

const DEFAULT_MAX_KEYS = 100_000;

export class RateLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #maxKeys: number;
  readonly #now: () => number;
  readonly #counters = new Map<string, Counter>();

  constructor(settings: RateLimit, now: () => number = Date.now) {
    this.#limit = settings.limit;
    this.#windowMs = settings.windowMs;
    this.#maxKeys = settings.maxKeys ?? DEFAULT_MAX_KEYS;
    this.#now = now;
  }

  // Учесть событие и сказать, укладывается ли оно в предел. Для писем и регистрации:
  // считается каждый запрос.
  take(key: string): boolean {
    if (this.isLimited(key)) {
      return false;
    }
    this.record(key);
    return true;
  }

  // Предел уже исчерпан? Событие не учитывается. Для входа: проверка до пароля.
  isLimited(key: string): boolean {
    const counter = this.#current(key);
    return counter !== undefined && counter.count >= this.#limit;
  }

  // Учесть событие без проверки. Возвращает начало окна, в котором событие учтено:
  // его передают в forgive.
  record(key: string): number {
    const counter = this.#current(key);
    if (counter !== undefined) {
      counter.count += 1;
      return counter.windowStart;
    }
    this.#makeRoom();
    const windowStart = this.#now();
    this.#counters.set(key, { count: 1, windowStart });
    return windowStart;
  }

  // Вернуть учтённое событие: попытка входа оказалась удачной (Н-1, TASK-019).
  // windowStart: что вернул record. Окно сменилось: ничего не делаем (Л-5, TASK-019),
  // иначе попытка из прошлого окна сняла бы неудачу нового.
  forgive(key: string, windowStart: number): void {
    const counter = this.#current(key);
    if (counter !== undefined && counter.windowStart === windowStart && counter.count > 0) {
      counter.count -= 1;
    }
  }

  size(): number {
    return this.#counters.size;
  }

  // Счётчик ключа в текущем окне; истёкший удаляется.
  #current(key: string): Counter | undefined {
    const counter = this.#counters.get(key);
    if (counter === undefined) {
      return undefined;
    }
    if (this.#now() - counter.windowStart >= this.#windowMs) {
      this.#counters.delete(key);
      return undefined;
    }
    return counter;
  }

  // Освободить место для нового ключа: удаляются первые ключи словаря.
  // Почему без перебора всех записей (Н-2, TASK-019): перебор 100 000 записей на каждую вставку
  // занимал цикл событий на миллисекунды. Map хранит ключи в порядке добавления, ключ
  // добавляется только с началом окна (истёкший удаляется и добавляется заново), поэтому
  // первые ключи это самые ранние окна: истёкшие, если они есть, всегда в начале.
  #makeRoom(): void {
    for (const key of this.#counters.keys()) {
      if (this.#counters.size < this.#maxKeys) {
        return;
      }
      this.#counters.delete(key);
    }
  }
}

// Ключ IP для ограничения частоты (Л-1, TASK-019).
// IPv4 и IPv4 в записи IPv6 (::ffff:1.2.3.4): сам адрес IPv4.
// IPv6: подсеть /64 (первые четыре группы). Почему: провайдер обычно выдаёт клиенту целую
// подсеть /64, и с ключом «адрес целиком» один клиент обходил бы предел, меняя адрес.
// Не IP (Fastify так не отдаёт, но тип строка): строка как есть.
export function rateLimitKeyOfIp(ip: string): string {
  if (isIPv4(ip)) {
    return ip;
  }
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped?.[1] !== undefined && isIPv4(mapped[1])) {
    return mapped[1];
  }
  // Зона (fe80::1%eth0) к подсети не относится.
  const address = ip.split('%')[0] ?? ip;
  if (!isIPv6(address)) {
    return ip;
  }
  return `${ipv6Groups(address).slice(0, 4).join(':')}::/64`;
}

// Восемь групп адреса IPv6 без ведущих нулей, в нижнем регистре. Адрес уже проверен isIPv6.
// «::» заменяет столько нулевых групп, сколько не хватает до восьми.
function ipv6Groups(address: string): string[] {
  const toGroups = (part: string) => (part === '' ? [] : part.split(':').flatMap(ipv4TailToGroups));
  const [head = '', tail] = address.toLowerCase().split('::');
  const headGroups = toGroups(head);
  const tailGroups = toGroups(tail ?? '');
  const zeros = Array.from({ length: 8 - headGroups.length - tailGroups.length }, () => '0');
  const groups = tail === undefined ? headGroups : [...headGroups, ...zeros, ...tailGroups];
  return groups.map((group) => Number.parseInt(group, 16).toString(16));
}

// Последняя часть вида 1.2.3.4 (адрес IPv4 в конце IPv6) это две группы.
function ipv4TailToGroups(group: string): string[] {
  if (!group.includes('.')) {
    return [group];
  }
  const bytes = group.split('.').map(Number);
  const [a = 0, b = 0, c = 0, d = 0] = bytes;
  return [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
}
