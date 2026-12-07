import { randomBytes } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';

// Хеш пароля argon2id (ТЗ 6.1, требование 1 docs/security/TASK-014.md).
// Параметры не ниже рекомендации OWASP: 19 МиБ памяти, 2 прохода, 1 поток.
// Алгоритм argon2id у библиотеки по умолчанию (тест проверяет начало хеша $argon2id$).
// Почему не передаём algorithm явно: в типах библиотеки это const enum, а с isolatedModules
// TypeScript не даёт обращаться к const enum из чужого пакета.
// Параметры записываются в сам хеш, поэтому verify их не требует, а смена параметров
// в будущем не ломает старые хеши.
const options = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };

export function hashPassword(password: string): Promise<string> {
  return hash(password, options);
}

// Фиктивный хеш для входа с почтой, которой нет (требование 3): считаем хеш всё равно,
// чтобы ответ «нет почты» занимал столько же времени, сколько «неверный пароль».
// Случайный пароль: совпасть ему не с чем.
let dummyHash: Promise<string> | undefined;

// Начать расчёт фиктивного хеша заранее. Вызывается при сборке маршрутов входа (routes.ts).
// Почему не при первом входе (Л-3, TASK-019): тогда первый вход с несуществующей почтой
// после запуска шёл бы дольше обычного и выдавал, что такой почты нет.
export function prepareDummyHash(): void {
  getDummyHash().catch(() => {
    // Расчёт не удался: при следующем обращении он начнётся заново. Ошибку увидит вход.
    dummyHash = undefined;
  });
}

function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(32).toString('base64url'));
  return dummyHash;
}

// Проверка пароля. storedHash не задан (пользователя нет): проверка идёт по фиктивному хешу
// и всегда даёт false.
export async function verifyPassword(
  storedHash: string | undefined,
  password: string,
): Promise<boolean> {
  if (storedHash === undefined) {
    await verify(await getDummyHash(), password);
    return false;
  }
  return verify(storedHash, password);
}
