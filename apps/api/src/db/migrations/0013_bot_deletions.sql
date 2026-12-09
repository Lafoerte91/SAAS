-- Удаление бота сразу стирает данные посетителей (TASK-033). Файл создан drizzle-kit generate.
-- - platform_updates.client_bot_id: ссылка события на бота клиента с каскадом;
-- - bot_deletions: отметка «бот удаляется в этой транзакции»;
-- - visits_delete_expired_unlinked: визит чата бота с отметкой тоже можно удалить.
-- Права роли приложения, FORCE, заполнение client_bot_id и триггер отметки:
-- 0014_bot_deletions_grants.sql.
CREATE TABLE "bot_deletions" (
	"account_id" uuid NOT NULL,
	"client_bot_id" uuid NOT NULL,
	CONSTRAINT "bot_deletions_pk" PRIMARY KEY("account_id","client_bot_id")
);
--> statement-breakpoint
ALTER TABLE "bot_deletions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "platform_updates" ADD COLUMN "client_bot_id" uuid;--> statement-breakpoint
ALTER TABLE "bot_deletions" ADD CONSTRAINT "bot_deletions_bot_fk" FOREIGN KEY ("account_id","client_bot_id") REFERENCES "public"."client_bots"("account_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_updates" ADD CONSTRAINT "platform_updates_client_bot_fk" FOREIGN KEY ("account_id","client_bot_id") REFERENCES "public"."client_bots"("account_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "platform_updates_client_bot_idx" ON "platform_updates" USING btree ("account_id","client_bot_id");--> statement-breakpoint
ALTER TABLE "platform_updates" ADD CONSTRAINT "platform_updates_client_bot_check" CHECK ("platform_updates"."client_bot_id" is null or ("platform_updates"."client_bot_id" = "platform_updates"."bot_id" and "platform_updates"."source" in ('telegram', 'max')));--> statement-breakpoint
CREATE POLICY "bot_deletions_account_isolation" ON "bot_deletions" AS PERMISSIVE FOR ALL TO "saas_app" USING ("bot_deletions"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid) WITH CHECK ("bot_deletions"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid);--> statement-breakpoint
ALTER POLICY "visits_delete_expired_unlinked" ON "visits" TO saas_app USING (("visits"."expires_at" < now() and not exists (select 1 from "conversation_visits" where "conversation_visits"."account_id" = "visits"."account_id" and "conversation_visits"."visit_id" = "visits"."id")) or exists (select 1 from "conversation_visits" join "conversations" on "conversations"."account_id" = "conversation_visits"."account_id" and "conversations"."id" = "conversation_visits"."conversation_id" join "bot_deletions" on "bot_deletions"."account_id" = "conversations"."account_id" and "bot_deletions"."client_bot_id" = "conversations"."client_bot_id" where "conversation_visits"."account_id" = "visits"."account_id" and "conversation_visits"."visit_id" = "visits"."id"));