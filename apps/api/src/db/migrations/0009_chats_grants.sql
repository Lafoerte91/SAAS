-- Права роли приложения для чатов в кабинете (TASK-025).
-- Почему отдельный файл: drizzle-kit не создаёт GRANT (см. 0001_grants_and_force.sql).

-- Чаты: имя и ник собеседника обновляются с каждым сообщением, время последнего сообщения
-- сдвигается, отметка просмотра ставится при открытии чата. Бот, посетитель и аккаунт
-- чата не меняются никогда.
GRANT UPDATE ("visitor_name", "visitor_username", "last_message_at", "last_read_at") ON "conversations" TO saas_app;--> statement-breakpoint

-- Сообщения: у исходящего меняются только статус доставки и код ошибки. Текст, направление,
-- чат и ключ повтора не меняются.
GRANT UPDATE ("status", "error") ON "messages" TO saas_app;
