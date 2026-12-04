-- Права роли приложения и FORCE ROW LEVEL SECURITY (TASK-014).
-- drizzle-kit не создаёт GRANT и FORCE, поэтому они в этой отдельной миграции.
-- Права выдаются каждой таблице явно: права по умолчанию на таблицы не настроены
-- (db-init/roles.sql), и новая таблица без строки здесь закрыта для приложения.
-- TRUNCATE, REFERENCES, TRIGGER роли приложения не выдаются нигде.

-- FORCE: политика действует и на владельца таблиц saas_owner.
-- Почему так: если приложение по ошибке войдёт в базу владельцем, чужие строки всё равно не видны.
ALTER TABLE "accounts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "memberships" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Таблицы с данными клиента: чтение и запись строк, ограничены политикой по аккаунту.
GRANT SELECT, INSERT, UPDATE, DELETE ON "accounts" TO saas_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "memberships" TO saas_app;--> statement-breakpoint

-- Указатель «пользователь → аккаунт»: приложение строки только добавляет.
-- Без DELETE (Н-4): указатель удаляется только вместе с членством, каскадом внешнего ключа.
-- Каскад выполняется от владельца таблиц, права роли приложения ему не нужны.
GRANT SELECT, INSERT ON "user_accounts" TO saas_app;--> statement-breakpoint

-- Пользователи: удаление пользователей пока не нужно ни одной функции, поэтому без DELETE.
-- UPDATE только на почту, хеш пароля и подтверждение почты.
GRANT SELECT, INSERT ON "users" TO saas_app;--> statement-breakpoint
GRANT UPDATE ("email", "password_hash", "email_verified_at") ON "users" TO saas_app;--> statement-breakpoint

-- Администраторы сервиса: приложение только проверяет, есть ли пользователь в списке.
-- Добавляет и удаляет строки только владелец saas_owner: иначе ошибка в коде приложения
-- могла бы выдать права администратора.
GRANT SELECT ON "service_admins" TO saas_app;--> statement-breakpoint

-- Сессии и одноразовые ссылки: удаляются при выходе и фоновой очисткой истёкших.
-- UPDATE только по нужным колонкам (Н-4). У сессии меняются текущий аккаунт и срок;
-- владелец и хеш идентификатора не меняются никогда: новая сессия это новая строка.
-- У одноразовой ссылки меняется только отметка об использовании.
GRANT SELECT, INSERT, DELETE ON "sessions" TO saas_app;--> statement-breakpoint
GRANT UPDATE ("current_account_id", "expires_at") ON "sessions" TO saas_app;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "email_tokens" TO saas_app;--> statement-breakpoint
GRANT UPDATE ("used_at") ON "email_tokens" TO saas_app;
