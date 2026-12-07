# Кабинет клиента и админка

Vue 3 + Vite, одностраничное приложение. Команды и проверка: `CLAUDE.md`, раздел «Команды».

- `src/main.ts`: запуск приложения.
- `src/router.ts`: адреса страниц.
- `src/pages/`: страницы, `src/components/`: общие части (шапка).
- `src/api/client.ts`: все запросы к серверу (`apiRequest`).
- `src/api/auth.ts`: запросы входа; `src/session.ts`: кто вошёл (только в памяти, сессия в cookie).
- `src/return-path.ts`: куда вернуться после входа; `src/link-token.ts`: токен из ссылки письма.
- Страница разработки `/dev/letters` (только `npm run dev:cabinet`): письма заглушки сервера, нужен `DEV_LETTERS=true` в `.env`.
- `vite.config.ts`: сборка и прокси на сервер в режиме разработки.
