# Проверка безопасности TASK-013. Кабинет: проверка пути запроса, правила ESLint, vue-router 4

- Дата: 2026-12-07
- Проверял: security
- Вердикт: находок уровня «средний» и выше нет. Находки Н-1 и Н-2 из `docs/security/TASK-011.md` закрыты.

## Что проверено

| № | Что | Результат |
|---|---|---|
| 1 | `apps/cabinet/src/api/client.ts`, `checkApiPath` (Н-2): запрос с cookie на чужой адрес | невозможен. Проверка до `fetch` и вне `try` (не превращается в «нет связи»). Отклоняются: не `/` в начале, `//`, любой `\`, чужой `origin` после `new URL(path, origin)`, несовпадение `pathname + search` с написанным (ловит `..`, `.`, `%2e%2e`, управляющие символы, пробелы по краям, фрагмент, не-ASCII). Дополнительно: случайный перебор 300 000 путей из опасных кусков (`//`, `\`, `%2e`, `%2f`, `%5c`, `@`, `:`, `;`, табуляция, перевод строки, `\0`, полноширинные `/` и пробел) по той же логике: 34 095 прошли проверку, у всех источник свой и путь под `/api/` или ровно `/health`, обходов 0 |
| 2 | Запрос на не-`/api` путь | невозможен: `pathname.startsWith('/api/') \|\| pathname === '/health'` после разбора, `..` отклоняется даже внутри `/api/`. `/API/`, `/Health`, `/health/x` отклоняются (тесты tester) |
| 3 | Обход через `init` | `credentials: 'include'` задаётся после `...init`, вызывающий его не меняет. Переадресация сервера на чужой адрес не уносит наши cookie: браузер шлёт туда только cookie того адреса |
| 4 | Прямые `fetch`/`XMLHttpRequest`/`sendBeacon`/`<base>` в кабинете в обход `apiRequest` | нет (поиск по `apps/cabinet` без `node_modules`) |
| 5 | `apiPath` | каждая часть через `encodeURIComponent`, `''`, `.`, `..` отклоняются; итог всё равно проходит `checkApiPath` в `send` |
| 6 | Тексты ошибок | `ApiPathError` и `ApiError` пишут только постоянные тексты; путь, код сервера и текст браузера в `message` не попадают. `serverError` ищет текст через `Object.hasOwn` |
| 7 | `apps/cabinet/dev-api-url.ts`, `devApiUrl` | только `http`/`https`, пробелы по краям обрезаются, адрес с логином или паролем отклоняется (`URL.username`/`password`), значение переменной в текст ошибки не попадает |
| 8 | `apps/cabinet/vite.config.ts`, прокси разработки | ключи `'/api/'` и `'/health'` из `devProxyPaths`; читаются только `CABINET_*` через `loadEnv`, в браузерную сборку не идут |
| 9 | Сборка (`npx vite build`, `dist` удалена) | в `dist` нет `CABINET_`, `VITE_`, `127.0.0.1`, `process.env`, `sourceMappingURL` |
| 10 | `eslint.config.js:310-369`, правила Н-1 | `no-restricted-properties` (`innerHTML`, `outerHTML`, `srcdoc`, `insertAdjacentHTML`, `createContextualFragment`, `document.write`/`writeln`), `no-eval`, `no-implied-eval`, `no-new-func`, `no-script-url`, `no-restricted-syntax` (объект с ключом `innerHTML`, `import(переменная)`), `vue/no-restricted-v-bind` (без учёта регистра), `vue/no-restricted-static-attribute` (`srcdoc`, `javascript:` в `href`/`src`/`action`/`formaction`). `npx eslint apps/cabinet eslint.config.js`: 0 замечаний |
| 11 | Зависимости | `apps/cabinet/node_modules/vue-router` 4.6.5 (и в `package-lock.json`), `npm audit --omit=dev`: 0 уязвимостей |
| 12 | Тесты | `npx vitest run --project cabinet`: 243 зелёных |

## Находки

Нет.

## Не про безопасность, для главной сессии

`npm run typecheck --workspace apps/cabinet` и `npm run build --workspace apps/cabinet` сейчас падают: `test/tester-task-013-eslint.test.ts(2,22)` и `(3,31)`, `TS2591: Cannot find name 'node:path'` / `'node:url'`. Файл tester использует модули Node, но попадает в `tsconfig.json` (браузерный, `types: ["vite/client"]`): в `exclude` и в `tsconfig.node.json` указан только `test/eslint-rules.test.ts`. Исправление: добавить `test/tester-task-013-eslint.test.ts` в `exclude` файла `apps/cabinet/tsconfig.json` и в `include` файла `apps/cabinet/tsconfig.node.json` (или шаблон `test/*eslint*.test.ts`). Критерий «сборка кабинета из корня проходит» сейчас не выполнен.

## На заметку (без пути эксплуатации)

1. `fetch` разбирает путь относительно базового адреса документа, а `checkApiPath` сверяет с `window.location.origin`. Расходятся, только если на странице есть `<base href>`; сейчас его нет, а вставить его можно только через XSS. Не добавлять `<base>` в `index.html`.
2. Уже известные пределы (reviewer/tester) подтверждаю: прокси Vite сравнивает `/health` по началу пути (только разработка); `window.document.write` не ловится ESLint; одиночная половинка суррогатной пары в `apiPath` даёт `URIError`, а не `ApiPathError` (путь не собирается, запроса нет).
3. Путь с закодированным `%2F` внутри части (`/api/sites/a%2Fb`) уходит на свой сервер как есть. Серверу не раскодировать `%2F` в разделитель при разборе маршрута (Fastify по умолчанию не раскодирует).
4. Если в проде API окажется на другом адресе, чем кабинет, `checkApiPath` отклонит все запросы. Это сработает «закрыто», не уязвимость; учесть в задаче деплоя.
