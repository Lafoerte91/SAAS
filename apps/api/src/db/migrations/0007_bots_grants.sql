-- Права роли приложения и FORCE ROW LEVEL SECURITY для ботов и чатов (TASK-024).
-- Почему отдельный файл: drizzle-kit не создаёт GRANT и FORCE (см. 0001_grants_and_force.sql).

-- FORCE: политика действует и на владельца таблиц saas_owner.
ALTER TABLE "client_bots" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "site_bots" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "conversations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "conversation_visits" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "messages" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "platform_updates" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Боты: подключение, удаление; меняются имя (при повторном подключении), токен, хеш секрета,
-- статус и приветствие. Аккаунт, мессенджер и номер бота в мессенджере не меняются никогда.
GRANT SELECT, INSERT, DELETE ON "client_bots" TO saas_app;--> statement-breakpoint
GRANT UPDATE ("username", "token_encrypted", "webhook_secret_hash", "status", "welcome_text") ON "client_bots" TO saas_app;--> statement-breakpoint

-- Указатель вебхуков: строки только добавляются (вместе с ботом), удаляются каскадом с ботом.
GRANT SELECT, INSERT ON "bot_webhooks" TO saas_app;--> statement-breakpoint

-- Привязка ботов к сайтам: полный список заменяется удалением и вставкой, UPDATE не нужен.
GRANT SELECT, INSERT, DELETE ON "site_bots" TO saas_app;--> statement-breakpoint

-- Чаты, визиты чатов и сообщения: пока только создаются и читаются.
-- Удаляются каскадом вместе с ботом или аккаунтом.
GRANT SELECT, INSERT ON "conversations" TO saas_app;--> statement-breakpoint
GRANT SELECT, INSERT ON "conversation_visits" TO saas_app;--> statement-breakpoint
GRANT SELECT, INSERT ON "messages" TO saas_app;--> statement-breakpoint

-- Сырые события: запись, затем отметка «разобрано» или код сбоя. Само событие не меняется.
-- Очистка старше 30 дней (ТЗ 9): в задаче фоновой очистки, DELETE выдаст она.
GRANT SELECT, INSERT ON "platform_updates" TO saas_app;--> statement-breakpoint
GRANT UPDATE ("processed_at", "error") ON "platform_updates" TO saas_app;
