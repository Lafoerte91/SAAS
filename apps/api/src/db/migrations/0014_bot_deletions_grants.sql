-- Права роли приложения, FORCE, заполнение ссылки событий на бота и триггер отметки
-- удаления бота (TASK-033). Почему отдельный файл: drizzle-kit не создаёт GRANT, FORCE
-- и триггеры (см. 0001_grants_and_force.sql).

-- FORCE: политика действует и на владельца таблиц saas_owner.
ALTER TABLE "bot_deletions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Отметка удаления: роль приложения её ставит и читает (чтение нужно политике визитов).
-- Без UPDATE и DELETE: отметка исчезает только каскадом вместе с ботом.
GRANT SELECT, INSERT ON "bot_deletions" TO saas_app;--> statement-breakpoint

-- Отметка не может пережить свою транзакцию. Проверка отложена до фиксации
-- (DEFERRABLE INITIALLY DEFERRED): к этому моменту бот уже удалён, и отметка вместе с ним.
-- Отметка ещё есть: бота не удалили, транзакция откатывается вся, вместе с удалёнными
-- визитами. Так свежие визиты чатов бота удаляются только в транзакции удаления бота.
-- Почему аккаунт ставится из строки: отметку видно только под её аккаунтом (RLS), и проверка
-- не должна зависеть от того, какой аккаунт стоит в транзакции к моменту фиксации.
-- После проверки прежнее значение возвращается.
-- Право EXECUTE на функцию роли приложения не нужно: триггер срабатывает без него.
CREATE FUNCTION "public"."bot_deletions_require_bot_deleted"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
DECLARE
  previous_account text := coalesce(current_setting('app.account_id', true), '');
  mark_left boolean;
BEGIN
  PERFORM set_config('app.account_id', NEW.account_id::text, true);
  mark_left := EXISTS (
    SELECT 1 FROM "public"."bot_deletions"
    WHERE "account_id" = NEW.account_id AND "client_bot_id" = NEW.client_bot_id
  );
  PERFORM set_config('app.account_id', previous_account, true);
  IF mark_left THEN
    RAISE EXCEPTION 'отметка удаления бота без удаления бота'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'bot_deletions_bot_deleted';
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "bot_deletions_bot_deleted" AFTER INSERT ON "bot_deletions"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "public"."bot_deletions_require_bot_deleted"();--> statement-breakpoint

-- Ссылка на бота у событий, записанных до этой миграции. События ботов, удалённых раньше,
-- удаляются: так теперь и происходит при удалении бота.
-- Почему FORCE снимается на время: миграцию выполняет владелец saas_owner, а под FORCE
-- без аккаунта он не видит ни одной строки. Без FORCE владелец таблицы политику обходит.
-- Всё внутри транзакции миграции: при ошибке FORCE не останется снятым (как в 0005).
ALTER TABLE "platform_updates" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "client_bots" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE "platform_updates" SET "client_bot_id" = "bot_id"
  WHERE "source" IN ('telegram', 'max')
    AND EXISTS (
      SELECT 1 FROM "client_bots"
      WHERE "client_bots"."account_id" = "platform_updates"."account_id"
        AND "client_bots"."id" = "platform_updates"."bot_id"
    );--> statement-breakpoint
DELETE FROM "platform_updates"
  WHERE "source" IN ('telegram', 'max') AND "client_bot_id" IS NULL;--> statement-breakpoint
ALTER TABLE "client_bots" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "platform_updates" FORCE ROW LEVEL SECURITY;
