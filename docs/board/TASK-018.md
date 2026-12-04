# TASK-018. Хвосты защиты слоя данных и мигающий тест запуска

- Статус: in_progress
- Исполнитель: developer
- Этап: 1
- Раздел ТЗ: 11
- Зависит от: TASK-016

## Цель

Закрыть низкие находки Н-1…Н-4 из `docs/security/TASK-016.md` и убрать нестабильность теста `server-start.test.ts`, который под нагрузкой не укладывается в предел времени. Режим срочной сдачи: один круг, без расширения объёма.

## Критерии приёмки

- [ ] Н-1: у `Proxy` в `closable` и `closableSession` ловушки `setPrototypeOf` и `preventExtensions` бросают ошибку; тест.
- [ ] Н-2: селектор ESLint ловит `_prepare` (`^(_?prepare|_)$`); `session.transaction` в `closableSession` запрещён; тест.
- [ ] Н-3: функция в `cause` не переносится в копию ошибки; тест: текст ошибки базы не попадает в журнал.
- [ ] Н-4: в `src/modules/**` запрещён импорт типов `PgTransaction`, `PgDatabase`, `PgSession` из `drizzle-orm/pg-core`; предел в комментарии `access.ts` уточнён.
- [ ] `server-start.test.ts`: меньше запусков отдельного процесса (общий запуск, где возможно) или проверка без отдельного процесса, где это не теряет смысла; тест стабилен: 5 полных прогонов `npx vitest run --project api` подряд без падений, время в «Заметках».
- [ ] Прогоны: `npx vitest run --project api`, `npx eslint apps eslint.config.js`, `npx tsc --noEmit -p apps/api`, `npx prettier --check apps/api eslint.config.js`.

## Заметки

