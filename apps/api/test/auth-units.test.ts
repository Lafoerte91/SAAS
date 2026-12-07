import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../src/modules/auth/password.ts';
import { RateLimiter, rateLimitKeyOfIp } from '../src/modules/auth/rate-limiter.ts';
import { hashSecretToken, newSecretToken } from '../src/modules/auth/secret-token.ts';
import {
  clearedSessionCookie,
  sessionCookie,
  sessionIdFromCookieHeader,
} from '../src/modules/auth/sessions.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';

// TASK-019: части входа без базы и без HTTP.

describe('пароль: argon2id', () => {
  it('хеш argon2id с параметрами OWASP (m = 19 МиБ, t = 2, p = 1) внутри самого хеша', async () => {
    const hash = await hashPassword('очень-длинный-пароль');

    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(hash).not.toContain('очень-длинный-пароль');
  });

  it('верный пароль проходит, неверный нет', async () => {
    const hash = await hashPassword('правильный-пароль');

    expect(await verifyPassword(hash, 'правильный-пароль')).toBe(true);
    expect(await verifyPassword(hash, 'неправильный-пароль')).toBe(false);
  });

  it('без хеша (нет такого пользователя): false', async () => {
    expect(await verifyPassword(undefined, 'любой-пароль')).toBe(false);
  });
});

describe('одноразовый секрет (сессия, ссылка из письма)', () => {
  it('32 случайных байта в base64url: 43 символа, каждый раз новый', () => {
    const first = newSecretToken();
    const second = newSecretToken();

    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(first, 'base64url')).toHaveLength(32);
    expect(first).not.toBe(second);
  });

  it('в базу идёт SHA-256 в шестнадцатеричном виде, не сам секрет', () => {
    const token = newSecretToken();

    expect(hashSecretToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashSecretToken(token)).toBe(hashSecretToken(token));
    expect(hashSecretToken(token)).not.toContain(token);
  });
});

describe('cookie сессии', () => {
  it('__Host-, HttpOnly, Secure, SameSite=Lax, Path=/, без Domain, 30 дней', () => {
    const cookie = sessionCookie('a'.repeat(43));

    expect(cookie.startsWith(`__Host-session=${'a'.repeat(43)};`)).toBe(true);
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
    expect(cookie).not.toMatch(/domain/i);
  });

  it('удаление cookie: пустое значение и Max-Age=0', () => {
    expect(clearedSessionCookie()).toMatch(/^__Host-session=;/);
    expect(clearedSessionCookie()).toContain('Max-Age=0');
  });

  it('идентификатор читается из заголовка Cookie среди других cookie', () => {
    const id = newSecretToken();

    expect(sessionIdFromCookieHeader(`a=1; __Host-session=${id}; b=2`)).toBe(id);
  });

  it.each([undefined, '', 'a=1', '__Host-session=короткий', 'session=' + 'a'.repeat(43)])(
    'нет cookie или значение не того вида (%s): undefined',
    (header) => {
      expect(sessionIdFromCookieHeader(header)).toBeUndefined();
    },
  );
});

describe('ограничение частоты', () => {
  function clock(start = 0) {
    let now = start;
    return { now: () => now, advance: (ms: number) => (now += ms) };
  }

  it('take: пропускает limit попыток за окно, дальше false', () => {
    const time = clock();
    const limiter = new RateLimiter({ limit: 3, windowMs: 1000 }, time.now);

    expect([1, 2, 3, 4].map(() => limiter.take('k'))).toEqual([true, true, true, false]);
  });

  it('после окна счёт начинается заново', () => {
    const time = clock();
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000 }, time.now);
    limiter.take('k');

    time.advance(1000);

    expect(limiter.take('k')).toBe(true);
  });

  it('ключи считаются раздельно', () => {
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000 });
    limiter.take('a');

    expect(limiter.take('b')).toBe(true);
    expect(limiter.take('a')).toBe(false);
  });

  it('isLimited и record: проверка без счёта и счёт неудач отдельно', () => {
    const limiter = new RateLimiter({ limit: 2, windowMs: 1000 });

    expect(limiter.isLimited('k')).toBe(false);
    limiter.record('k');
    expect(limiter.isLimited('k')).toBe(false);
    limiter.record('k');
    expect(limiter.isLimited('k')).toBe(true);
  });

  it('forgive: возвращает учтённое событие (удачный вход не считается неудачей)', () => {
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000 });
    const windowStart = limiter.record('k');

    limiter.forgive('k', windowStart);

    expect(limiter.isLimited('k')).toBe(false);
  });

  it('forgive без записи ничего не делает', () => {
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000 });

    limiter.forgive('k', Date.now());

    expect(limiter.size()).toBe(0);
  });

  // Л-5 (docs/security/TASK-019.md): попытка, учтённая в прошлом окне, не снимает неудачу
  // нового окна.
  it('forgive с началом прошлого окна не трогает счётчик нового окна', () => {
    const time = clock();
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000 }, time.now);
    const oldWindow = limiter.record('k');
    time.advance(1000);
    const newWindow = limiter.record('k');

    limiter.forgive('k', oldWindow);

    expect(newWindow).not.toBe(oldWindow);
    expect(limiter.isLimited('k')).toBe(true);
  });

  // Н-2 (docs/security/TASK-019.md): при полном словаре вставка не перебирает все записи.
  it('вставка в полный счётчик на 100 000 ключей быстрая (без полного перебора)', () => {
    const limiter = new RateLimiter({ limit: 1, windowMs: 3_600_000 });
    for (let index = 0; index < 100_000; index += 1) {
      limiter.record(`full-${index}`);
    }
    const started = performance.now();
    for (let index = 0; index < 1000; index += 1) {
      limiter.record(`new-${index}`);
    }
    const perInsert = (performance.now() - started) / 1000;

    expect(limiter.size()).toBe(100_000);
    expect(perInsert).toBeLessThan(0.1);
  });

  it('при переполнении удаляются самые старые по началу окна', () => {
    const time = clock();
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000, maxKeys: 2 }, time.now);
    limiter.record('old');
    time.advance(10);
    limiter.record('newer');
    time.advance(10);

    limiter.record('newest');

    expect(limiter.isLimited('old')).toBe(false);
    expect(limiter.isLimited('newer')).toBe(true);
    expect(limiter.isLimited('newest')).toBe(true);
  });

  it('память ограничена: при переполнении старые записи удаляются', () => {
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000, maxKeys: 3 });
    for (const key of ['a', 'b', 'c', 'd', 'e']) {
      limiter.take(key);
    }

    expect(limiter.size()).toBeLessThanOrEqual(3);
  });
});

// Л-1 (docs/security/TASK-019.md): у клиента IPv6 обычно целая подсеть /64,
// поэтому ключ ограничения частоты для IPv6 — подсеть /64.
describe('ключ IP для ограничения частоты', () => {
  it.each([
    ['1.2.3.4', '1.2.3.4'],
    ['::ffff:1.2.3.4', '1.2.3.4'],
    ['::FFFF:1.2.3.4', '1.2.3.4'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:db8:1:2::ffff', '2001:db8:1:2::/64'],
    ['2001:DB8:1:2:aaaa::1', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['64:ff9b::1.2.3.4', '64:ff9b:0:0::/64'],
  ])('%s → %s', (ip, key) => {
    expect(rateLimitKeyOfIp(ip)).toBe(key);
  });

  it('адреса одной подсети /64 дают один ключ, разных подсетей разные', () => {
    expect(rateLimitKeyOfIp('2001:db8:1:2::1')).toBe(rateLimitKeyOfIp('2001:db8:1:2:ffff::9'));
    expect(rateLimitKeyOfIp('2001:db8:1:2::1')).not.toBe(rateLimitKeyOfIp('2001:db8:1:3::1'));
  });

  it('не IP (так не бывает, но request.ip строка): ключ сама строка', () => {
    expect(rateLimitKeyOfIp('unknown')).toBe('unknown');
  });
});

describe('письма: заглушка в памяти', () => {
  it('сохраняет письма по порядку', async () => {
    const mailer = new MemoryMailer();

    await mailer.send({ to: 'a@example.test', subject: 'Тема', text: 'Текст' });

    expect(mailer.sent).toEqual([{ to: 'a@example.test', subject: 'Тема', text: 'Текст' }]);
  });

  it('хранит не больше 100 последних писем: память процесса не растёт без конца', async () => {
    const mailer = new MemoryMailer();
    for (let index = 0; index < 105; index += 1) {
      await mailer.send({ to: `${index}@example.test`, subject: 'Т', text: 'Т' });
    }

    expect(mailer.sent).toHaveLength(100);
    expect(mailer.sent[0]?.to).toBe('5@example.test');
  });
});
