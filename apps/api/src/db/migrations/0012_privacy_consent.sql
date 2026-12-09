-- Согласие с политикой обработки данных при регистрации (TASK-032): время и редакция политики.
-- Файл создан drizzle-kit generate. У уже существующих пользователей поля пустые.
-- Права роли приложения не меняются, отдельного файла прав нет: INSERT на users выдан на всю
-- таблицу (0001_grants_and_force.sql) и действует на новые колонки, а UPDATE выдан только
-- по колонкам email, password_hash, email_verified_at, поэтому согласие после записи
-- роль приложения изменить не может.
ALTER TABLE "users" ADD COLUMN "privacy_consent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "privacy_policy_version" text;