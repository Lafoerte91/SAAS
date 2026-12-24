import { hashPassword, verifyPassword } from '../src/password.ts';

// Опыт с хешем: запуск из папки study командой `npx tsx scripts/try-hash.ts`.
const password = 'мой-пароль-123';

const first = await hashPassword(password);
const second = await hashPassword(password);

console.log('Пароль:        ', password);
console.log('Хеш 1:         ', first);
console.log('Хеш 2:         ', second);
console.log('Хеши одинаковы?', first === second ? 'да' : 'нет (в каждый подмешана своя соль)');
console.log('Пароль подходит к хешу 1?  ', await verifyPassword(first, password));
console.log('Пароль подходит к хешу 2?  ', await verifyPassword(second, password));
console.log('Чужой пароль подходит?     ', await verifyPassword(first, 'другой-пароль'));
