# Модуль auth

Регистрация, подтверждение почты, вход, сброс пароля, сессии, письма со ссылками (TASK-019).

- `routes.ts`: маршруты `/api/auth/*`, `GET /api/me`, `POST /api/me/current-account`.
- `with-member.ts`: обёртка `withMember` для будущих маршрутов кабинета (сессия, членство, роль).
- `current-session.ts`: сессия запроса из cookie.
- `sessions.ts`: cookie и строки таблицы `sessions`.
- `email-tokens.ts`: одноразовые ссылки из писем.
- `password.ts`: хеш argon2id.
- `rate-limiter.ts`: ограничение частоты в памяти процесса.
- `mailer.ts`, `letters.ts`: отправка писем (пока заглушка в памяти) и их тексты.
- `dev-letters.ts`: маршрут разработки `GET /api/dev/letters` (письма заглушки), только при `DEV_LETTERS=true` и не при `NODE_ENV=production` (TASK-020).

Пользователи и членства читаются через функции модуля `accounts`.
