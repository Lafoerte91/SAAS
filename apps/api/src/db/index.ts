// Слой данных для модулей (TASK-014). Отсюда модули берут только:
// - withAccount и withoutAccount: единственный путь к базе;
// - тип транзакции;
// - ошибку базы DatabaseError (код SQLSTATE, ограничение, таблица; без значений запроса);
// - схему таблиц.
// Подключение, пул и драйвер наружу не выдаются. Правило ESLint запрещает модулям
// импортировать другие файлы папки db/ и драйверы базы.
export { DatabaseError, withAccount, withoutAccount, type Transaction } from './access.ts';
export * from './schema.ts';
