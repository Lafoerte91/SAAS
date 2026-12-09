# Модуль auth

Регистрация, подтверждение почты, вход, сброс пароля, сессии, письма со ссылками (TASK-019).

- `routes.ts`: маршруты `/api/auth/*`, `GET /api/me`, `POST /api/me/current-account`, `GET /api/public-settings` (адрес и редакция политики обработки данных для галочки согласия при регистрации, TASK-032).
- `with-member.ts`: обёртка `withMember` для будущих маршрутов кабинета (сессия, членство, роль).
- `current-session.ts`: сессия запроса из cookie.
- `sessions.ts`: cookie и строки таблицы `sessions`; очистка истёкших (TASK-027).
- `email-tokens.ts`: одноразовые ссылки из писем; очистка использованных и истёкших старше 7 дней (TASK-027).
- `password.ts`: хеш argon2id.
- `rate-limiter.ts`: ограничение частоты в памяти процесса.
- `session-rate-limit.ts`: общий предел запросов кабинета на сессию (TASK-027).
- `mailer.ts`, `letters.ts`: отправка писем (интерфейс и заглушка в памяти) и их тексты; `smtp-mailer.ts`: отправка по SMTP (TASK-030); `choose-mailer.ts`: выбор отправки по настройкам.
- `dev-letters.ts`: маршрут разработки `GET /api/dev/letters` (письма заглушки), только при `DEV_LETTERS=true` и не при `NODE_ENV=production` (TASK-020).

Пользователи и членства читаются через функции модуля `accounts`.
