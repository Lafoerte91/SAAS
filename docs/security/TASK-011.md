# Проверка безопасности TASK-011. Каркас кабинета (Vue 3 + Vite)

- Дата: 2026-11-30
- Проверял: агент `security`
- Что смотрел: `apps/cabinet/**` (src, test, `vite.config.ts`, `dev-api-url.ts`, `index.html`, `package.json`, tsconfig), корневые `package.json`, `package-lock.json`, `eslint.config.js`, `.env.example`. Исходники Vite 8.4.0 (настройки сервера разработки по умолчанию), `@vue/test-utils` 2.6.0 (как используется `js-beautify`).
- Как проверял: `npm audit`, `npm audit --omit=dev`; разбор `package-lock.json` скриптом (источники, integrity, install-скрипты, транзитивные зависимости); сборка `npm run build --workspace apps/cabinet` и поиск в собранных файлах (папка `dist` после проверки удалена); временный скрипт в scratchpad: `apiRequest` с заглушкой `fetch` (тела ошибок, ключи прототипа, `credentials`), разбор путей через `new URL` как в браузере; ESLint на пробных файлах через `--stdin` (файлы в проекте не создавались). Сервер разработки не запускался, полный `npm test` не запускался, `.env` не открывался, код проекта и файл задачи не менялись.

## Вердикт

**Чисто (done).** Находок уровня «средний» и выше нет. Две находки уровня «низкий»: пробелы в защитных мерах, через которые сейчас ничего не проходит (пути эксплуатации в текущем коде нет), но которые нужно закрыть до первых экранов с данными клиентов. Решение главной сессии принять 5 уязвимостей среднего уровня в `@vue/test-utils` подтверждаю.

## Что проверено

| # | Пункт | Результат |
|---|---|---|
| 1 | `npm audit` | 5 moderate: `glob` (GHSA-3g3m-2fjr-6pw4), `minimatch` (GHSA-g3hv-75wg-m249), через `editorconfig`, `js-beautify`, `@vue/test-utils` |
| 1 | `npm audit --omit=dev` | 0 |
| 1 | Источники пакетов в `package-lock.json` | все сторонние пакеты из `https://registry.npmjs.org/`, у всех `integrity` sha512. Своих пакетов вне workspaces нет. `.npmrc` в репозитории нет |
| 1 | Install-скрипты | только `esbuild` (уже был, от `tsx`/`vitest`) и `fsevents` (необязательный, только macOS). У новых пакетов кабинета install-скриптов нет. Нативные части `vite` 8 (rolldown) ставятся необязательными зависимостями без скриптов |
| 1 | Транзитивные зависимости | `vue-router` 5.5.3: **66 пакетов** (`unplugin`, `chokidar`, `@vue-macros/common`, `mlly`, `local-pkg`, `@babel/parser` 8, `@vue/devtools-kit` и др.). У `vue` 23, `zod` 0. Итого рабочих (`dependencies`) пакетов кабинета 74. Для сравнения `vue-router` 4.6.5: одна зависимость (`@vue/devtools-api`). См. «на заметку», п. 1 |
| 1 | 5 moderate в `@vue/test-utils` | **принять: подтверждаю.** `@vue/test-utils` встраивает в свою сборку только ядро `js-beautify` (форматирование `html()`), `glob` и `editorconfig` вызываются лишь в `js-beautify/js/lib/cli.js`, который ни тесты, ни сборка не запускают. Пакеты только в `devDependencies`, в сборку не попадают (проверено). Уязвимый код недостижим даже в тестах |
| 2 | `v-html`, `innerHTML`, `outerHTML`, `eval`, `new Function`, `import(...)` по строке, `localStorage`, `sessionStorage`, `document.cookie` в `apps/cabinet/src` и `test` | нет |
| 2 | `client.ts`: текст сервера на экран | `message` всегда наш текст. Код ошибки сервера только в поле `code`, на экран не выводится (`CabinetPage.vue` выводит только свои тексты). Тело `{"error":"<img src=x onerror=alert(1)>"}` дало общий текст |
| 2 | `client.ts`: ключи прототипа | `{"error":"__proto__"}`, `"toString"`, `"constructor"`: общий текст (`Object.hasOwn`, `client.ts:93`). `{"__proto__":{"error":"internal_error"}}`: общий текст, `code: null`. Ответ `{"status":"ok","__proto__":{...}}`: схема Zod возвращает новый объект без лишних ключей, загрязнения `Object.prototype` нет. `{"error":{...}}` и не JSON: общий текст |
| 2 | `client.ts`: отключить `credentials` | `{ credentials: 'omit' }` из вызова переписывается на `include` (`client.ts:69`, порядок `{...init, credentials}`). Остальные поля `init` (`mode`, `headers`, `redirect`) проходят как есть, это нормально |
| 2 | `client.ts`: запрос на чужой адрес | **возможен**, если путь придёт не постоянной строкой. Находка Н-2 |
| 3 | Маршрутизатор (`router.ts`) | три маршрута, нет `beforeEach`, `redirect`, `?next=` и чтения `route.query`. Открытых перенаправлений нет. `RouterLink` только с постоянным `to="/"` |
| 4 | Переменные окружения в сборке | в `dist/assets/*.js` нет `CABINET`, `127.0.0.1`, `3000`, `VITE_`, `process.env`, `import.meta`, имён и значений секретов из `.env.example`; нет `sourceMappingURL`, нет кода `devtools`/`unplugin`/`chokidar`. Из адресов только `/health` и служебные строки Vue и Zod. `loadEnv(mode, repoRoot, 'CABINET_')` читает только `CABINET_*` и только в конфиге; `envDir` браузерной сборки остаётся `apps/cabinet`, префикс для браузера `VITE_` |
| 4 | `dev-api-url.ts` | только `http`/`https`, текст ошибки без значения переменной |
| 4 | Сервер разработки | `host`, `server.cors`, `allowedHosts`, `fs` не переопределены: по умолчанию Vite 8.4.0 `host: "localhost"`, `allowedHosts: []` (защита от DNS rebinding), CORS только для `localhost`/`127.0.0.1`/`[::1]`, `fs.strict: true`, `fs.deny`: `.env`, `.env.*`, ключи, `.npmrc`, `.git` |
| 4 | Прокси разработки | пересылает только префикс `/health` (ключ прокси Vite совпадает по началу пути, `/healthX` тоже уйдёт на `apps/api`, вреда нет). `changeOrigin` не включён, `ws` не включён |
| 4 | `.env.example` | все значения пустые, `CABINET_DEV_API_URL=` без значения |
| 5 | ESLint на пробных файлах | `.ts`: ловится только `el.innerHTML = …`. Не ловятся: `insertAdjacentHTML`, `document.write`, `eval`, `new Function`, `setTimeout` со строкой, `el['inner'+'HTML']`, `createContextualFragment`, `h('div', { innerHTML })`, `location.href = t`, `import(t)`. `.vue`: **не ловятся** `<div :innerHTML="t">`, `v-bind="{ innerHTML: t }"`, `<a href="javascript:…">`, `<iframe :srcdoc="t">`. Находка Н-1 |
| 6 | `index.html` (исходный и собранный) | встроенных скриптов, стилей и внешних ресурсов нет. После сборки один `<script type="module" src="/assets/…">` и один `<link rel="stylesheet">` со своего адреса; полифил modulepreload Vite вшит в файл JS, а не в HTML |

## Находки

### Н-1. Правила ESLint не ловят вставку разметки через привязку `:innerHTML` и другие способы. Низкий

`eslint.config.js:34-37` и `:47-51`. Критерий задачи «тексты выводятся только как текст, правило `vue/no-v-html` включено» создаёт впечатление, что вставку разметки ловит линтер. Но в Vue привязка `:innerHTML` (или `v-bind="{ innerHTML: … }"`) делает ровно то же, что `v-html`, а `vue/no-v-html` её не видит. `no-restricted-properties` ловит только прямое обращение `x.innerHTML`.

Воспроизведение (файл не создаётся):
```sh
printf '%s\n' '<script setup lang="ts">' 'const t = "x";' '</script>' '<template><div :innerHTML="t"></div><a href="javascript:alert(1)">x</a></template>' \
  | npx eslint --stdin --stdin-filename apps/cabinet/src/ProbePage.vue
# 0 ошибок
```

Сейчас в коде кабинета таких мест нет, поэтому уровень низкий. Когда появятся экраны с текстами клиентов (лид-магнит, приветствие, названия ссылок, сообщения посетителей), это прямой путь к XSS в кабинете, где лежит сессия клиента.

Исправление (в блоке для `apps/cabinet/src/**/*.{ts,vue}`):
- `no-restricted-properties`: добавить `insertAdjacentHTML`, `createContextualFragment`, `srcdoc`, `{ object: 'document', property: 'write' }`, `{ object: 'document', property: 'writeln' }`.
- `no-eval`, `no-implied-eval` (`setTimeout`/`setInterval` со строкой), `no-new-func`, `no-script-url`: `'error'`.
- `no-restricted-syntax`: `Property[key.name='innerHTML']`, `Property[key.name='outerHTML']` (объекты для `h()` и `v-bind`), `MemberExpression[property.value='innerHTML']` (обращение `el['innerHTML']`); `ImportExpression[source.type!='Literal']` (динамический импорт по строке).
- Для шаблонов (`.vue`): `vue/no-restricted-v-bind` с `innerHTML`, `outerHTML`, `srcdoc`; `vue/no-restricted-static-attribute` или `vue/no-restricted-syntax` на `href`/`src` со значением `javascript:`; `vue/no-v-text-v-html-on-component`.
- Тест: пробные файлы через `eslint --stdin` в тестах tester (как выше), каждый способ должен давать ошибку.

### Н-2. `apiRequest` отправляет запрос на чужой сайт, если путь начинается с `//`, `/\`, пробела или содержит адрес целиком. Низкий

`apps/cabinet/src/api/client.ts:69`: `fetch(path, …)` без проверки `path`. Браузер разбирает путь относительно адреса страницы по правилам WHATWG URL, поэтому (проверено через `new URL(path, 'https://cabinet.example/sites')`):

| `path` | куда уйдёт запрос |
|---|---|
| `//evil.example/x` | `https://evil.example/x` |
| `/\evil.example/x`, `\\evil.example/x`, `\/evil.example`, `/\/evil.example` | `https://evil.example/…` |
| ` //evil.example`, `\t//evil.example`, `/\t/evil.example` | `https://evil.example/` (пробел и табуляция отбрасываются) |
| `https://evil.example/x` | `https://evil.example/x` |
| `/api/sites/../../health` | `https://cabinet.example/health` (выход из префикса) |

Сейчас `apiRequest` вызывается только с постоянной строкой `'/health'`, путь от посетителя не приходит, поэтому уровень низкий. Риск появится, как только путь будут собирать из данных (`/api/sites/${id}`, адрес из ответа сервера, параметр маршрута): запрос с телом (пароль, данные формы, будущий заголовок против CSRF) уйдёт на чужой сервер, а его ответ кабинет примет как ответ нашего сервера. Cookie нашего домена браузер чужому сайту не отправит.

Исправление: в `send` проверять путь до `fetch`:
```ts
const url = new URL(path, window.location.origin);
if (url.origin !== window.location.origin || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
  throw new ApiError('bad_response', badResponseMessage, null, null); // или отдельная причина
}
```
и тест на каждую строку таблицы. Части пути из данных подставлять только через `encodeURIComponent` (тогда `../` и `/` из `id` не меняют путь), тест на `id = '../admin'`.

## На заметку (без пути эксплуатации сейчас)

1. **Цепочка поставки `vue-router` 5.** Пятая версия включает в себя сборочный инструмент файловых маршрутов (бывший `unplugin-vue-router`), отсюда 66 транзитивных пакетов в `dependencies`, в том числе `chokidar`, `unplugin`, `local-pkg`, `mlly`, второй `@babel/parser`. В браузерную сборку они не попадают (проверено), но ставятся и выполняются при сборке и в `npm audit --omit=dev` считаются рабочими. Это в несколько раз увеличивает поверхность атаки через захват чужого пакета по сравнению с `vue-router` 4.6.5 (одна зависимость). Install-скриптов у них нет, источник реестр npm, хеши закреплены. Решение за lead: оставить 5 (поддерживается, будущее Vue) или взять 4.6.x, пока файловые маршруты не нужны. В любом случае: CI только `npm ci`, версии закреплены точно (так и сделано).
2. **Сервер разработки и `--host`.** `npm run dev:cabinet -- --host` откроет Vite в локальной сети. `fs.allow` по умолчанию это корень workspaces (весь репозиторий: `spikes/`, `docs/`, исходники `apps/api`); `.env*` и ключи закрыты `fs.deny`. Не запускать с `--host` вне доверенной сети; `server.host` в конфиге не менять на `0.0.0.0`.
3. **Ключ прокси `/health`** совпадает по началу строки. Когда появится префикс `/api`, задавать его как `'/api/'` (со слэшем), чтобы `/apiX` не уходил на сервер; при желании регулярным выражением `'^/api/'`.
4. **`ApiError.code`** хранит строку сервера как есть. Сейчас на экран не выводится. Правило: на экран только `message`; `code` сравнивать только с известными значениями.
5. **Ответ `204 No Content`** (отмечено reviewer): `readJson` вернёт `undefined`, схема его отвергнет, пользователь увидит «непонятный ответ». Не уязвимость, но при обработке не ослаблять проверку схемой для остальных ответов.
6. **Zod в сборке целиком** (в JS есть строки JSON Schema): на безопасность не влияет, на размер да. `zod/mini` при желании.

## Требование к Content-Security-Policy кабинета

Для задачи, где сервер начнёт отдавать собранный кабинет (`index.html` и `assets/`). Политика для HTML кабинета отдельная от политики API (TASK-009, на заметку), API её не ослабляет.

```
Content-Security-Policy:
  default-src 'none';
  script-src 'self';
  style-src 'self';
  img-src 'self' data:;
  font-src 'self';
  connect-src 'self';
  manifest-src 'self';
  form-action 'self';
  frame-ancestors 'none';
  base-uri 'none';
  object-src 'none'
```

- Без `'unsafe-inline'` и `'unsafe-eval'`: собранный кабинет их не требует (встроенных скриптов и стилей в `dist/index.html` нет, Vue в браузере без компилятора шаблонов, `new Function` в сборке нет). Привязки `:style` Vue ставит через CSSOM, CSP их не блокирует.
- Если кабинету понадобится внешний ресурс (счётчик Метрики в самом кабинете, платёжная форма, шрифты), добавлять конкретный адрес в нужную директиву, не `*` и не `https:`.
- `require-trusted-types-for 'script'` пока не включать: рантайм Vue использует `innerHTML` для статических частей шаблонов; вернуться, если понадобится.
- Вместе с CSP: `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin` (или `strict-origin-when-cross-origin`), `Strict-Transport-Security`, `X-Frame-Options: DENY` (дубль `frame-ancestors` для старых браузеров), `Cross-Origin-Opener-Policy: same-origin`; `index.html` с `Cache-Control: no-cache`, `assets/*` с длинным кешем (имена с хешем).
- Тест: ответ на `/` и на неизвестный адрес SPA (`/nichego`, сервер отдаёт `index.html`) содержит эти заголовки; ответ `/assets/*.js` с верным `Content-Type`.
- Режим разработки (Vite вставляет встроенные стили и клиент HMR) под эту политику не подпадает, CSP только для собранного кабинета.

## Обязательно для следующих задач кабинета

Списки из `docs/security/TASK-008.md` (пункты 4-11), `TASK-009.md` (2-5), `TASK-010.md` (1-3) в силе. Добавить:

1. **До первого экрана с данными клиентов:** закрыть Н-1 (правила ESLint) и Н-2 (проверка пути в `apiRequest`, `encodeURIComponent` для частей пути).
2. **Вход и регистрация.** Пароль только в теле `POST`, никогда в адресе или `query`. Ошибки входа одним текстом («неверная почта или пароль») без различения «нет такой почты» и «неверный пароль», то же для «забыли пароль» и регистрации на занятую почту. Поля пароля `autocomplete="current-password"`/`"new-password"`, `type="password"`. Ограничение частоты на сервере (ТЗ 11). Пароли argon2id или bcrypt. Ссылки подтверждения и сброса одноразовые, со сроком, токен не в журнале (TASK-009, п. 2); страница по ссылке убирает токен из адреса (`history.replaceState`) и не грузит внешних ресурсов (`Referrer-Policy`).
3. **Перенаправление после входа.** Если появится `?next=`/`?redirect=`: принимать только имя маршрута или путь, который `router.resolve` находит среди своих маршрутов и который начинается с `/`, не с `//` и не содержит `\`; иначе на `/`. Тест на `//evil.example`, `/\evil.example`, `https://evil.example`, `javascript:alert(1)`. Никогда `window.location = next`.
4. **Сессия только в cookie** `HttpOnly; Secure; SameSite=Lax` (или `Strict`), `Path=/`, без `Domain` (только наш хост), желательно имя с префиксом `__Host-`. Никаких токенов сессии и данных клиента в `localStorage`, `sessionStorage`, `IndexedDB`, в адресе или в состоянии, которое пишется на диск. Новый идентификатор сессии при входе и при смене аккаунта (переключатель ТЗ 6.1), удаление на сервере при выходе. Кабинет не знает значения cookie и не читает `document.cookie`.
5. **CSRF** (ТЗ 11): `SameSite` плюс проверка `Origin` на сервере для всех изменяющих методов (`POST`, `PUT`, `PATCH`, `DELETE`), отсутствие `Origin` на таком запросе = отказ. Изменения только не-`GET` методами. Тело только `application/json` (сервер отвергает `text/plain` и формы на маршрутах кабинета, иначе простая форма с чужого сайта обходит предварительный запрос CORS). Тест «чужой `Origin` → 403», «нет `Origin` → 403».
6. **CORS на сервере.** В проде кабинет и API с одного источника (как в разработке через прокси), тогда CORS для кабинета не нужен вовсе и не включается. Если разнесутся по поддоменам: явный список источников из настроек, `credentials: true` только с ним, никогда `origin: true`, `*` или отражение `Origin`; `Vary: Origin`. CORS для скрипта виджета отдельный, на его маршрутах, без `credentials` (TASK-008, п. 4).
7. **Вывод текстов клиентов и посетителей.** Только `{{ }}` и `textContent`. Никаких `v-html`, `:innerHTML`, `insertAdjacentHTML`, разбора Markdown в HTML. Ссылки из данных (`:href` для ссылок кампаний, политики, CRM): только после проверки `new URL(...)` с протоколом `http:`/`https:` (тест на `javascript:`, `data:`, `vbscript:`, пробелы и регистр `JaVaScRiPt:`); внешние ссылки с `rel="noopener noreferrer"` при `target="_blank"`. Имена полей `fields` из ответа `validation_error` выводить только как текст (TASK-009, на заметку). В заголовок вкладки (`document.title`) тоже только текст.
8. **Данные одного аккаунта.** Кабинет никогда не передаёт `account_id` в теле или адресе как доказательство доступа (ТЗ 11: только из сессии). Переключатель аккаунта меняет аккаунт на сервере (в сессии), после переключения кабинет сбрасывает все загруженные данные прежнего аккаунта.
9. **Ответы API с данными клиента**: `Cache-Control: no-store`, чтобы браузер и прокси не хранили их.
10. **CSP и заголовки для HTML кабинета**: раздел выше, с тестом.
11. **Новые зависимости кабинета**: `npm view` перед установкой, точная версия, проверка install-скриптов и числа транзитивных пакетов в отчёте developer; `npm audit --omit=dev` = 0.
