# TASK-013. Кабинет: проверка пути запроса, правила ESLint, vue-router 4

- Статус: done
- Исполнитель: developer
- Этап: 1
- Раздел ТЗ: 11
- Зависит от: TASK-011, TASK-012 (по очереди установки пакетов)

## Цель

Закрыть находки Н-1 и Н-2 из `docs/security/TASK-011.md` и замечания, отложенные при приёмке каркаса кабинета, до первого экрана с данными клиентов.

## Критерии приёмки

- [x] Н-2: `apiRequest` принимает только путь своего сервера. Отклоняются до вызова `fetch`: `//evil.example`, `/\evil.example`, `\evil.example`, путь с пробелом или табуляцией в начале, полный адрес `https://...`, путь не с `/`, путь с `\`, путь, который после разбора выходит из разрешённых префиксов (`/api/`, `/health`), в том числе через `..`. Проверка через `new URL(path, origin)` и сравнение источника. Тест на каждую строку таблицы из отчёта. Ошибка программиста (неверный путь) отличается от ошибки сети.
- [x] Помощник для подстановки частей пути из данных (через `encodeURIComponent`) и тест, что идентификатор с `/`, `..`, `?`, `#` не меняет путь.
- [x] Н-1: правила ESLint для кода кабинета по списку из отчёта: `vue/no-restricted-v-bind` для `innerHTML`, `outerHTML`, `srcdoc`; `no-eval`, `no-implied-eval`, `no-new-func`, `no-script-url`; запрет `insertAdjacentHTML`, `document.write`, `createContextualFragment`; запрет записи свойства `innerHTML` любым способом, который ловится статически. Каждое правило проверено на временном файле (файл удалить), результат в «Заметках». Что статически поймать нельзя, перечислить.
- [x] `vue-router` переведён на 4.6.x. Тесты маршрутов зелёные. В «Заметках»: число транзитивных пакетов до и после (`npm ls --all --omit=dev` для кабинета), `npm audit --omit=dev` даёт 0.
- [x] Ответ `204 No Content` в `apiRequest` обрабатывается без ошибки, когда вызывающий не ждёт тела. Тест есть.
- [x] `devApiUrl` отклоняет адрес с логином и паролем и обрезает пробелы по краям; значение в текст ошибки не попадает. Тесты `tester:` приведены в соответствие с новым правилом, это записано в «Заметках».
- [x] Прокси разработки: префикс `'/api/'` со слэшем на конце и `/health`.
- [x] Существующие тесты зелёные, тесты с пометкой `tester:` не ослаблены. `npm test`, `npm run lint` и сборка кабинета из корня проходят.

## Заметки

2026-12-04, developer. Готово к ревью.

Файлы:

- `apps/cabinet/src/api/client.ts`: проверка пути `checkApiPath` до `fetch`, класс `ApiPathError`, помощник `apiPath`, функция `apiRequestWithoutBody`.
- `apps/cabinet/dev-api-url.ts`: обрезка пробелов, отказ адресу с логином и паролем, список `devProxyPaths` (`'/api/'`, `'/health'`).
- `apps/cabinet/vite.config.ts`: прокси берёт список из `devProxyPaths`.
- `apps/cabinet/vitest.config.ts`: адрес страницы в тестах `https://cabinet.example/` (иначе у happy-dom `about:blank` и сверять источник не с чем).
- `apps/cabinet/tsconfig.json`, `tsconfig.node.json`: тест правил ESLint проверяется как код для Node.
- `apps/cabinet/package.json`, `package-lock.json`: `vue-router` 5.5.3 → 4.6.5.
- `eslint.config.js`: только блок кабинета (правила Н-1) и новый маленький блок для тестов кабинета.
- Тесты: новые `test/api-path.test.ts`, `test/dev-proxy.test.ts`, `test/eslint-rules.test.ts`; правки в `test/api-client.test.ts`, `test/dev-api-url.test.ts`.

Как устроено:

- Н-2. Путь отклоняется (`ApiPathError`, до `fetch`), если: не начинается с `/`; начинается с `//`; содержит `\`; `new URL(path, origin)` даёт чужой источник; путь после разбора не равен написанному (так ловятся `..`, `.`, `%2e%2e`, табуляция и перевод строки внутри, фрагмент `#`); путь не `/health` и не под `/api/`. Строже критерия в двух местах, намеренно: `/health` разрешён точным совпадением (не префиксом, `/healthX` отклонён), и любой `..` отклоняется, даже если остаётся внутри `/api/` (иначе строка отчёта `/api/sites/../../health` прошла бы, потому что `/health` разрешён). `ApiPathError` не наследует `ApiError`: это ошибка программиста, а не сети; сам путь в текст ошибки не пишется.
- Помощник: `` apiPath`/api/sites/${id}/links` `` кодирует каждую часть через `encodeURIComponent`. Части `..`, `.` и пустая отклоняются (`ApiPathError`): `encodeURIComponent` точки не меняет.
- 204: `apiRequestWithoutBody(path, init)` возвращает `void`, тело успешного ответа не читает. `apiRequest` со схемой на 204 по-прежнему даёт `bad_response` (проверка схемой не ослаблена, тест есть).
- `devApiUrl`: пустая строка это адрес по умолчанию; строка только из пробелов по-прежнему ошибка.

Правки тестов `tester:`:

- `test/api-client.test.ts`: путь `'/ping'` заменён на `'/api/ping'` во всех тестах (29 мест): `/ping` теперь вне разрешённых префиксов. Проверки не менялись.
- `test/dev-api-url.test.ts`: два теста приведены к новому правилу и стали строже. «Адрес с пробелами по краям»: было «либо ошибка, либо адрес http», стало «возвращается ровно `http://127.0.0.1:3000`». «Адрес http с логином и паролем»: было «если отклонён, секрета нет в тексте», стало «отклонён всегда, секрета нет в тексте».

Н-1, правила ESLint (блок `apps/cabinet/src/**/*.{ts,vue}`, `apps/cabinet/test/**/*.ts`). Проверено двумя способами: тест `test/eslint-rules.test.ts` (32 теста через `lintText`) и временные файлы `apps/cabinet/src/__probe__.ts`, `ProbePage.vue` (`npx eslint`, файлы удалены). Результат на временных файлах:

| Код | Правило |
|---|---|
| `el.innerHTML = t`, `el['outerHTML'] = t`, `el.insertAdjacentHTML(...)`, `document.write(t)`, `range.createContextualFragment(t)` | `no-restricted-properties` |
| `eval(t)` | `no-eval` |
| `setTimeout('alert(1)', 1)` | `no-implied-eval` |
| `new Function(t)` | `no-new-func` |
| `location.href = 'javascript:alert(1)'` | `no-script-url` |
| `{ innerHTML: t }`, `import(t)` | `no-restricted-syntax` |
| `:innerHTML`, `:outerHTML`, `:srcdoc` | `vue/no-restricted-v-bind` |
| `v-bind="{ innerHTML: t }"` | `vue/no-restricted-syntax` |
| `<a href="javascript:alert(1)">` | `vue/no-restricted-static-attribute` |

Статически не ловится (на тех же файлах 0 срабатываний, требование для ревью): `el['inner' + 'HTML'] = t` и `el[name] = t`; `el.setAttribute('srcdoc', t)`; `<a :href="t">` и `location.href = t` с адресом `javascript:` из переменной (адреса из данных проверять через `new URL` и протокол `http:`/`https:`); `setTimeout(переменная со строкой)`; `DOMParser`. В тестах кабинета `no-script-url` выключено отдельным блоком: там строки `javascript:` это проверяемые значения.

vue-router. Установлена 4.6.5 (последняя 4.6.x, тег `v4-latest`), точная версия. Рабочие пакеты кабинета по `package-lock.json`: было 75 (`vue-router` тянул 66), стало 28 (`vue-router` тянет 1: `@vue/devtools-api` 6.6.4). Install-скриптов у новых пакетов нет. `npm audit --omit=dev`: 0 до и после. Код маршрутов не менялся, тесты маршрутов зелёные.

Замечание про npm (не про код): `npm install`, `npm ls` из Git Bash падали с `Cannot set properties of null (setting 'peer')`. Причина: ссылки workspaces в `node_modules/@saas/` созданы с путём `c:\Projects\...` (маленькая буква диска), а Git Bash запускает npm 10.4.0 из `C:\Projects\...`, и npm не находит цели ссылок. Установка сделана той же командой, но с рабочей папкой `c:/Projects/SAAS`. Число пакетов посчитано скриптом по `package-lock.json` (совпало с отчётом security: 66) и `npm ls --all --omit=dev --parseable --workspace apps/cabinet` (30 строк после).

Как проверить (из корня):

```
npx vitest run --project cabinet
npx eslint apps/cabinet eslint.config.js
npm run typecheck --workspace apps/cabinet
npm run build --workspace apps/cabinet
npx prettier --check apps/cabinet eslint.config.js
npm audit --omit=dev
```

Результат: `vitest --project cabinet` 7 файлов, 176 тестов зелёные; `npm test` 40 файлов, 953 теста зелёные; eslint, typecheck, сборка, prettier чисто. Папка `dist` после сборки удалена.

2026-12-04, главная сессия, ответы на открытые вопросы: (1) `/health` точным совпадением и запрет любого `..` оставить: строже критерия, в пользу безопасности; (2) регистр буквы диска в ссылках `node_modules/@saas/` сейчас не чинить (переустановка `node_modules` при работающих агентах и малом месте на диске рискованна); обход: запускать npm с рабочей папкой `c:/Projects/SAAS`. Починить в задаче деплоя или при следующей чистой установке.

### reviewer, 2026-12-07

Принято. Прогоны: `npx vitest run --project cabinet` (7 файлов, 176 тестов), `npx eslint apps eslint.config.js`, `npm run typecheck`, сборка кабинета, `prettier --check`: всё чисто. Критерии Н-1, Н-2, `apiPath`, vue-router 4.6.5, ответ 204, `devApiUrl`, прокси разработки проверены по коду.

Рекомендации, не блокируют (известные пределы):
1. Коммит: правки `eslint.config.js` смешаны с TASK-016/018; к TASK-013 относятся блоки кабинета (около строк 276-356).
2. `dev-api-url.ts:10`: прокси Vite сравнивает `/health` по началу пути, `/healthX` в разработке тоже уйдёт на сервер; `apiRequest` такие пути сам отклоняет.
3. `client.ts:75`: строка запроса с пробелом или не-ASCII отклоняется; будущим экранам собирать параметры через `URLSearchParams`.
4. Правило ESLint ловит `document.write(...)`, но не `window.document.write(...)`.

### tester, 2026-12-07

Прогоны из `c:/Projects/SAAS`:

- `npx vitest run --project cabinet`: до дописывания 7 файлов, 176 тестов; после 9 файлов, 243 теста, всё зелёное.
- `npx eslint apps eslint.config.js`: 0 замечаний.
- `npx prettier --check apps/cabinet eslint.config.js`: чисто.
- `npm run typecheck --workspace apps/cabinet` и `packages/shared`: чисто. Общий `npm run typecheck` падает только в `apps/api` (`test/auth-units.test.ts`, `test/config-cabinet.test.ts`: нет модулей `src/modules/auth/*`, нет `Config.cabinet`). Это тесты TASK-019, которая сейчас в работе у developer (TDD, код ещё не написан); к TASK-013 не относится.
- `npm run build --workspace apps/cabinet`: собрано, `dist` удалена.

Дописано (код продукта не менялся):

- `apps/cabinet/test/tester-task-013-api-path.test.ts` (50 тестов): обход проверки пути (`javascript:`, `data:`, `blob:`, `HTTPS://` заглавными, `%2E%2E`, `.%2e`, `%2e.`, `%2e`, `..` в конце, `\r\n`, нулевой символ, пробел в конце и внутри, полноширинный слэш, `/API/`, `/Health`, `/health/`, `/health/x`, `/health.`, пустой фрагмент, `\` в строке запроса); разрешённые пути со строкой запроса вида `?next=//evil.example` уходят на свой сервер; `ApiPathError` без полей сетевой ошибки; неверный путь при недоступной сети остаётся ошибкой пути; `credentials: 'omit'` в `init` не отключает cookie. `apiPath`: часть в строке запроса не добавляет параметров, несколько частей, `0`, `-1`, `...`, ` .. `, `%2E%2E`, `\`; одиночная половинка суррогатной пары даёт ошибку (сейчас `URIError`, не `ApiPathError`; путь всё равно не собирается, не блокирует); путь из `apiPath` с частями `../../health`, `//evil.example`, `https://...` проходит проверку и остаётся под `/api/sites/`. `apiRequestWithoutBody`: 200 с телом и с телом не JSON без ошибки, 500 со страницей прокси даёт общий текст, код `toString` не находит свойство прототипа, на 204 cookie отправляются.
- `apps/cabinet/test/tester-task-013-eslint.test.ts` (17 тестов): `el.innerHTML += t`, `document['write'](t)`, чтение и деструктуризация `innerHTML`, `Function(...)` без `new`, `setTimeout` с шаблонной строкой, `window.setTimeout('...')`, `JAVASCRIPT:` заглавными, ключ `['innerHTML']` в объекте; в шаблоне `.vue`: `:innerhtml` строчными, `.outerHTML`, `v-bind="{ 'srcdoc': t }"`, `src`/`action`/`formaction` с `javascript:`; в тестах кабинета `no-script-url` выключено, а запрет `innerHTML` действует; обычные `:href`, ссылки и `iframe src` не задеваются.

Итог: все критерии покрыты тестами, падений нет. Статус `security`.

Исправление tester после замечания security (2026-12-07): `test/tester-task-013-eslint.test.ts` использует `node:path` и `node:url`, а проверялся браузерным `tsconfig.json`, и `typecheck` и сборка кабинета падали с TS2591. В первом прогоне я этого не увидел: код выхода брался у `tail`, а не у `npm`. Файл добавлен в `exclude` в `apps/cabinet/tsconfig.json` и в `include` в `apps/cabinet/tsconfig.node.json`, так же как `test/eslint-rules.test.ts`. Повторный прогон: `npm run typecheck --workspace apps/cabinet` и `npm run build --workspace apps/cabinet` проходят (`dist` удалена), `npx vitest run --project cabinet` 9 файлов, 243 теста, `npx eslint apps/cabinet` и `npx prettier --check apps/cabinet` чисто.

### security, 2026-12-07

Отчёт: `docs/security/TASK-013.md`. Уязвимостей нет, Н-1 и Н-2 из `docs/security/TASK-011.md` закрыты. Проверены: `checkApiPath` (плюс перебор 300 000 путей, обходов на чужой адрес или не-`/api` путь 0), `apiPath`, тексты ошибок без пути и значений, `devApiUrl` (логин и пароль отклоняются, значение не в тексте ошибки), прокси разработки, сборка без `CABINET_`/`VITE_`/адресов, правила ESLint, `vue-router` 4.6.5, `npm audit --omit=dev` 0, `vitest --project cabinet` 243 зелёных.

Не про безопасность: `npm run typecheck` и `npm run build` кабинета падают на `test/tester-task-013-eslint.test.ts` (`TS2591`, нет типов `node:path`/`node:url`): файл не исключён из `tsconfig.json` и не добавлен в `tsconfig.node.json`, как `test/eslint-rules.test.ts`. Решение за главной сессией. Статус оставлен `security`.

### главная сессия, 2026-12-07

Принято, `done`. Проверено перед приёмкой: `npm run typecheck --workspace apps/cabinet` и сборка кабинета (код выхода 0), `npx vitest run --project cabinet` (9 файлов, 243 теста), `eslint`, `prettier` чисто. Известные пределы: из заметок reviewer, tester, security (прокси `/health` по началу пути в разработке, `window.document.write`, `URIError` на половинке суррогатной пары, не добавлять `<base>` в `index.html`, сервер и кабинет на одном адресе при деплое). `package-lock.json` в коммит задачи не вошёл: в нём смешаны изменения TASK-016 и идущей TASK-019; войдёт в коммит TASK-019.
