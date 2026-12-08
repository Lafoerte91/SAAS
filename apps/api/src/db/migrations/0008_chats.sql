-- Чаты в кабинете (TASK-025): собеседник, время последнего сообщения, отметка просмотра,
-- статус доставки и ключ повтора ответа, имя файла, строка /start с визитом.
-- Файл создан drizzle-kit generate. Руками изменено одно: у messages_visit_fk действие
-- ON DELETE SET NULL ("visit_id") со списком колонок (drizzle-kit пишет без списка, и тогда
-- PostgreSQL обнулил бы и account_id, а он NOT NULL; так же sessions_current_account_fk).
-- Уже записанные чаты получают last_message_at = время миграции: боевых данных ещё нет.
-- Права роли приложения: 0009_chats_grants.sql.
ALTER TABLE "messages" DROP CONSTRAINT "messages_type_check";--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "visitor_name" text;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "visitor_username" text;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "last_message_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "last_read_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "file_name" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "status" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "error" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "client_key" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "visit_id" uuid;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_visit_fk" FOREIGN KEY ("account_id","visit_id") REFERENCES "public"."visits"("account_id","id") ON DELETE SET NULL ("visit_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversations_last_message_idx" ON "conversations" USING btree ("account_id","last_message_at","id");--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_client_key_unique" UNIQUE("account_id","conversation_id","client_key");--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_status_check" CHECK ("messages"."status" is null or "messages"."status" in ('sending', 'sent', 'failed'));--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_error_check" CHECK ("messages"."error" is null or "messages"."error" in ('blocked', 'bot_disconnected', 'rate_limited', 'failed'));--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_client_key_check" CHECK ("messages"."client_key" ~ '^[A-Za-z0-9_-]{16,64}$');--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_type_check" CHECK ("messages"."type" in ('text', 'photo', 'document', 'voice', 'other', 'start'));