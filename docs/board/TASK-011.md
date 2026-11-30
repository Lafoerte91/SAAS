# TASK-011. Каркас кабинета (Vue 3 + Vite)

- Статус: test
- Исполнитель: developer
- Этап: 1
- Раздел ТЗ: 4, 4.1, 6.1, 11
- Зависит от: TASK-008

## Цель

Пустой, но рабочий кабинет: открывается в браузере, умеет ходить на сервер, проверяется теми же командами `npm test` и `npm run lint`. На него лягут экраны регистрации, сайтов и чатов.

## Критерии приёмки

- [x] `apps/cabinet`: Vue 3 + Vite + TypeScript в строгом режиме (общий `tsconfig.base.json`), одностраничное приложение без отрисовки на сервере. Версии пакетов взяты через `npm view`, список в «Заметках».
- [x] Vue Router: страница-заглушка «Вход», страница-заглушка «Кабинет» и страница «Не найдено». Без настоящей авторизации: её делает задача регистрации.
- [x] Общий каркас страницы: шапка с названием сервиса и местом под переключатель аккаунта (ТЗ 6.1), область содержимого. Вёрстка читается на телефоне.
- [x] Модуль обращения к серверу: одна функция-обёртка над `fetch`, которая отправляет cookie (`credentials: 'include'`), разбирает ответ схемой Zod из `packages/shared` и превращает тела ошибок сервера (`{"error": "..."}`) в понятную ошибку для экрана. Сырые ответы и тексты ошибок сервера пользователю не показываются.
- [x] Страница «Кабинет» показывает состояние сервера: запрашивает `GET /health` через эту обёртку и выводит «сервер доступен» или «сервер недоступен». Тест с заглушкой `fetch` на оба случая и на неверный формат ответа.
- [x] Режим разработки: `npm run dev:cabinet` из корня; запросы к API идут через прокси Vite на сервер `apps/api`, адрес сервера из переменной окружения, в `.env.example` без значения.
- [x] Тексты и данные выводятся только как текст: в коде нет `v-html` и `innerHTML`. Правило ESLint `vue/no-v-html` включено как ошибка.
- [x] ESLint понимает `.vue` (плагин `eslint-plugin-vue`), Prettier форматирует `.vue`, `vue-tsc` проверяет типы в `npm run lint`. Правило `no-explicit-any` действует и в `.vue`.
- [x] Тесты компонентов на Vitest с `@vue/test-utils`: маршруты открывают нужные страницы, неизвестный адрес открывает «Не найдено».
- [x] Сборка `npm run build --workspace apps/cabinet` проходит; папка сборки в `.gitignore`.
- [x] Существующие тесты сервера остаются зелёными; `npm test` и `npm run lint` из корня проходят.
- [x] `CLAUDE.md`, раздел «Команды»: добавлены команды кабинета.

Не входит: регистрация, вход, сессии, CORS и CSRF на сервере, заголовки безопасности для HTML кабинета (решаются в задаче, где кабинет начинает отдавать сервер).

## Заметки

### developer, 2026-11-30: сделано, на ревью

Изменённые и новые файлы:
- `apps/cabinet/package.json` (зависимости, скрипты `dev`, `build`, `typecheck`), `apps/cabinet/README.md`
- `apps/cabinet/index.html`, `apps/cabinet/vite.config.ts` (прокси `/health` на `apps/api`), `apps/cabinet/dev-api-url.ts` (адрес сервера из `CABINET_DEV_API_URL`, проверка Zod: только http/https)
- `apps/cabinet/tsconfig.json` (браузерный код: `moduleResolution: bundler`, DOM, `vite/client`), `apps/cabinet/tsconfig.node.json` (конфиги Vite/Vitest), `apps/cabinet/vitest.config.ts` (среда happy-dom)
- `apps/cabinet/src/`: `main.ts`, `router.ts`, `App.vue`, `components/AppHeader.vue`, `pages/LoginPage.vue`, `pages/CabinetPage.vue`, `pages/NotFoundPage.vue`, `api/client.ts` (`apiRequest`, `ApiError`), `styles.css`
- `apps/cabinet/test/`: `api-client.test.ts`, `cabinet-page.test.ts`, `router.test.ts`, `dev-api-url.test.ts` (22 теста)
- корень: `package.json` (скрипт `dev:cabinet`, `eslint-plugin-vue`, `vue-eslint-parser`), `package-lock.json`, `eslint.config.js` (правила `.vue`, `vue/no-v-html: error`, запрет `innerHTML`/`outerHTML` в коде кабинета), `.env.example` (`CABINET_DEV_API_URL=`), `vitest.config.ts` (только комментарий), `CLAUDE.md` (раздел «Команды»)
- `.gitignore` не менялся: правило `dist/` уже покрывает `apps/cabinet/dist/` (проверено `git status --ignored`).
- `apps/api/src` и `packages/shared` не менялись.

Версии (`npm view`, 2026-11-30, закреплены точно): vue 3.5.46, vue-router 5.5.3, vite 8.4.0, @vitejs/plugin-vue 6.0.11, vue-tsc 3.3.14 (peer `typescript >=5.0.0`, с typescript 6.0.3 работает), @vue/test-utils 2.6.0, happy-dom 21.0.4, eslint-plugin-vue 10.13.0, vue-eslint-parser 10.4.2, zod 4.6.7. jsdom 31 не взят: требует Node ^22.22.2, в проекте ^22.13.

Как проверить (из корня): `npm install`, `npm test` (252 теста: api 227, shared 3, cabinet 22), `npm run lint`, `npm run build --workspace apps/cabinet`. Вручную: `npm run dev` и `npm run dev:cabinet`, открыть адрес Vite, на «Кабинете» «Сервер доступен»; адрес `/nichego` открывает «Не найдено».

Не проверено: живой запуск `npm run dev:cabinet` и прокси в браузере (сервер разработки по условию не запускался; конфиг Vite загружается при сборке без ошибок); вёрстка на телефоне только по коду (meta viewport, перенос шапки `flex-wrap`), в браузере телефона не смотрел.

`npm audit`: 5 moderate в dev-зависимостях (`@vue/test-utils` -> `js-beautify` -> `glob`/`minimatch`), только в тестах, в сборку не попадают; исправление по совету npm это откат test-utils на 2.4.11.

Открытые вопросы: название сервиса в шапке рабочее («Виджет и аналитика», константа в `AppHeader.vue`); префикс адресов API кабинета не задан в ТЗ, поэтому прокси пересылает только `/health`, новые маршруты добавляются в список `apiPaths` в `vite.config.ts`.

2026-12-01, reviewer (запись внесена главной сессией по его отчёту): принято. Сам прогнал `npm test` (252 из 252), `npm run lint`, сборку кабинета; в собранных файлах нет адреса сервера и имён переменных. Правила ESLint проверены на временных файлах: `vue/no-v-html`, запрет `innerHTML` и `outerHTML`, `no-explicit-any` срабатывают. Проверки сервера не ослаблены.
Решения главной сессии: (1) общий префикс адресов сервера `/api` вводится в первой задаче с настоящими маршрутами, `/health` остаётся без префикса; записано в ТЗ 4.1; (2) 5 уязвимостей среднего уровня в зависимостях для разработки (`@vue/test-utils` → `js-beautify` → `glob`, `minimatch`) принимаются: в сборку не попадают, `npm audit --omit=dev` даёт 0; вернуться при выходе новой версии `@vue/test-utils`; (3) название в шапке остаётся рабочим до решения владельца продукта.
На потом: запретить также `insertAdjacentHTML` и `document.write`, когда появятся экраны с текстами клиентов; ответ `204 No Content` в `client.ts` обработать с первым маршрутом без тела. Для tester: нет теста на известный код 4xx и на то, что `credentials: 'omit'` из вызова переписывается на `include`. Статус `test`.
