-- Боты клиента, чаты, сообщения, сырые события и указатель вебхуков (TASK-024).
-- Файл создан drizzle-kit generate. Руками изменено одно: уникальный ключ visits (account_id, id)
-- создаётся раньше ссылки conversation_visits_visit_fk, которая на него опирается
-- (drizzle-kit ставил его после, и миграция падала; так же было в 0004_widget.sql).
-- Права роли приложения и FORCE: 0007_bots_grants.sql.
CREATE TABLE "bot_webhooks" (
	"client_bot_id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "client_bots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"messenger_bot_id" text NOT NULL,
	"username" text NOT NULL,
	"token_encrypted" text NOT NULL,
	"webhook_secret_hash" text NOT NULL,
	"status" text NOT NULL,
	"welcome_text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "client_bots_platform_bot_unique" UNIQUE("platform","messenger_bot_id"),
	CONSTRAINT "client_bots_account_id_id_unique" UNIQUE("account_id","id"),
	CONSTRAINT "client_bots_account_id_id_platform_unique" UNIQUE("account_id","id","platform"),
	CONSTRAINT "client_bots_platform_check" CHECK ("client_bots"."platform" in ('telegram', 'max')),
	CONSTRAINT "client_bots_status_check" CHECK ("client_bots"."status" in ('active', 'disconnected')),
	CONSTRAINT "client_bots_messenger_bot_id_check" CHECK ("client_bots"."messenger_bot_id" ~ '^[0-9]{1,20}$'),
	CONSTRAINT "client_bots_username_check" CHECK ("client_bots"."username" ~ '^[A-Za-z0-9_]{5,32}$')
);
--> statement-breakpoint
ALTER TABLE "client_bots" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "conversation_visits" (
	"account_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"visit_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_visits_pk" PRIMARY KEY("account_id","conversation_id","visit_id")
);
--> statement-breakpoint
ALTER TABLE "conversation_visits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"client_bot_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"messenger_user_id" text NOT NULL,
	"crm_type" text,
	"crm_chat_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversations_bot_user_unique" UNIQUE("account_id","client_bot_id","messenger_user_id"),
	CONSTRAINT "conversations_account_id_id_unique" UNIQUE("account_id","id"),
	CONSTRAINT "conversations_platform_check" CHECK ("conversations"."platform" in ('telegram', 'max')),
	CONSTRAINT "conversations_crm_type_check" CHECK ("conversations"."crm_type" is null or "conversations"."crm_type" in ('bitrix24', 'amocrm'))
);
--> statement-breakpoint
ALTER TABLE "conversations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"type" text NOT NULL,
	"text" text,
	"file_ref" text,
	"crm_status" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_direction_check" CHECK ("messages"."direction" in ('in', 'out')),
	CONSTRAINT "messages_type_check" CHECK ("messages"."type" in ('text', 'photo', 'document', 'voice', 'other'))
);
--> statement-breakpoint
ALTER TABLE "messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "platform_updates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"source" text NOT NULL,
	"bot_id" uuid NOT NULL,
	"update_id" bigint NOT NULL,
	"payload" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"error" text,
	CONSTRAINT "platform_updates_update_unique" UNIQUE("account_id","source","bot_id","update_id"),
	CONSTRAINT "platform_updates_source_check" CHECK ("platform_updates"."source" in ('telegram', 'max', 'bitrix24', 'amocrm')),
	CONSTRAINT "platform_updates_payload_check" CHECK (jsonb_typeof("platform_updates"."payload") = 'object')
);
--> statement-breakpoint
ALTER TABLE "platform_updates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "site_bots" (
	"account_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"client_bot_id" uuid NOT NULL,
	CONSTRAINT "site_bots_pk" PRIMARY KEY("account_id","site_id","platform"),
	CONSTRAINT "site_bots_platform_check" CHECK ("site_bots"."platform" in ('telegram', 'max'))
);
--> statement-breakpoint
ALTER TABLE "site_bots" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "visits" ADD CONSTRAINT "visits_account_id_id_unique" UNIQUE("account_id","id");--> statement-breakpoint
ALTER TABLE "bot_webhooks" ADD CONSTRAINT "bot_webhooks_bot_fk" FOREIGN KEY ("account_id","client_bot_id") REFERENCES "public"."client_bots"("account_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_bots" ADD CONSTRAINT "client_bots_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_visits" ADD CONSTRAINT "conversation_visits_conversation_fk" FOREIGN KEY ("account_id","conversation_id") REFERENCES "public"."conversations"("account_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_visits" ADD CONSTRAINT "conversation_visits_visit_fk" FOREIGN KEY ("account_id","visit_id") REFERENCES "public"."visits"("account_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_bot_fk" FOREIGN KEY ("account_id","client_bot_id") REFERENCES "public"."client_bots"("account_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_fk" FOREIGN KEY ("account_id","conversation_id") REFERENCES "public"."conversations"("account_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_updates" ADD CONSTRAINT "platform_updates_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_bots" ADD CONSTRAINT "site_bots_site_fk" FOREIGN KEY ("account_id","site_id") REFERENCES "public"."sites"("account_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_bots" ADD CONSTRAINT "site_bots_bot_fk" FOREIGN KEY ("account_id","client_bot_id","platform") REFERENCES "public"."client_bots"("account_id","id","platform") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "messages_conversation_created_idx" ON "messages" USING btree ("account_id","conversation_id","created_at");--> statement-breakpoint
CREATE POLICY "client_bots_account_isolation" ON "client_bots" AS PERMISSIVE FOR ALL TO "saas_app" USING ("client_bots"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid) WITH CHECK ("client_bots"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "conversation_visits_account_isolation" ON "conversation_visits" AS PERMISSIVE FOR ALL TO "saas_app" USING ("conversation_visits"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid) WITH CHECK ("conversation_visits"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "conversations_account_isolation" ON "conversations" AS PERMISSIVE FOR ALL TO "saas_app" USING ("conversations"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid) WITH CHECK ("conversations"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "messages_account_isolation" ON "messages" AS PERMISSIVE FOR ALL TO "saas_app" USING ("messages"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid) WITH CHECK ("messages"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "platform_updates_account_isolation" ON "platform_updates" AS PERMISSIVE FOR ALL TO "saas_app" USING ("platform_updates"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid) WITH CHECK ("platform_updates"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "site_bots_account_isolation" ON "site_bots" AS PERMISSIVE FOR ALL TO "saas_app" USING ("site_bots"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid) WITH CHECK ("site_bots"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid);