# Скрипт виджета

TypeScript без фреймворков, один файл `dist/widget.js` (IIFE), стили в Shadow DOM. Ставится на сайт клиента одной строкой из кабинета:

```html
<script async src="https://АДРЕС_СЕРВИСА/api/widget.js" data-site-key="КЛЮЧ_САЙТА"></script>
```

Сервер отдаёт собранный файл по адресу `/api/widget.js` (`apps/api/src/modules/widget/script-route.ts`).

## Команды (из корня репозитория)

| Команда                                    | Что делает                                                                                                           |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `npm run build --workspace apps/widget`    | сборка `dist/widget.js` и проверка: не больше 50 КБ в gzip, без глобальных переменных                                |
| `npm test`                                 | модульные тесты (Vitest + happy-dom) вместе с остальными пакетами                                                    |
| `npm run test:e2e --workspace apps/widget` | сборка и сквозные тесты в Chromium (Playwright). Первый раз: `npx playwright install chromium` в папке `apps/widget` |

## Где что

- `src/main.ts`: точка входа, всё в `try/catch`.
- `src/widget.ts`: связь частей и обработчики страницы.
- `src/rules.ts`: правила показа окон; `src/visit.ts`, `src/storage.ts`: визит и метки в localStorage и cookie.
- `src/api.ts`: запросы к `/api/widget/:siteKey/...`; `src/validate.ts`: проверка ответов (форма схем `packages/shared`, сверяется тестом `test/validate.test.ts`).
- `src/metrika.ts`: цели и ClientID Метрики (`docs/research/yandex-metrika-js-api.md`).
- `src/navigation.ts`: переход к боту `https://t.me/<бот>?start=<код>`.
- `src/ui/`: вид по макету «Строгий» (`docs/design/widget-mockups.html`).
