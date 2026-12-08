# Модуль platforms

Общий интерфейс мессенджера («площадка», TZ.md, раздел 4.1). Код остальных модулей не знает, Telegram это или MAX.

- `platform.ts`: интерфейс `BotPlatform` (проверка токена, вебхук, отправка текста, разбор события) и ошибка `PlatformError`.
- `telegram/client.ts`: клиент Telegram Bot API (`getMe`, `setWebhook`, `deleteWebhook`, `sendMessage`). Конспект: `docs/research/telegram-bot-api.md`, раздел 8.
- `telegram/updates.ts`: разбор события Telegram в общий вид (личное сообщение: текст, `/start`, фото, файл, голосовое, прочее вложение).
- `updates.ts`: сырые события в `platform_updates` (сохранение без повторов, отметка «разобрано» или ошибка, очистка старше 30 дней, TASK-027).
- `send.ts`: отправка текста с повтором после 429 (не больше 3 попыток, ожидание не дольше 60 с).
