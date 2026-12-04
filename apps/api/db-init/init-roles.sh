#!/bin/sh
# Первый запуск контейнера базы (TASK-014). Официальный образ postgres выполняет скрипты
# из /docker-entrypoint-initdb.d один раз, на пустом томе с данными, от суперпользователя
# POSTGRES_USER. Этот скрипт:
#   1) создаёт роли, владельца базы и права по файлу roles.sql (паролей в нём нет);
#   2) задаёт пароли ролям из переменных окружения SAAS_OWNER_PASSWORD и SAAS_APP_PASSWORD.
# Пароли передаются в psql переменными (-v) и подставляются как строка SQL через :'имя':
# psql сам экранирует значение, поэтому кавычка в пароле не ломает команду.
# Команды идут через стандартный ввод, а не через -c: в тексте после -c psql переменные не подставляет.
# Скрипт может быть запущен или подключён образом через source (если у файла нет права
# на исполнение), поэтому в нём нет exit и set: ошибка psql (ON_ERROR_STOP) останавливает запуск.

: "${SAAS_OWNER_PASSWORD:?задайте SAAS_OWNER_PASSWORD в .env}"
: "${SAAS_APP_PASSWORD:?задайте SAAS_APP_PASSWORD в .env}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -f /db-init/roles.sql

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v owner_password="$SAAS_OWNER_PASSWORD" \
  -v app_password="$SAAS_APP_PASSWORD" <<'EOSQL'
ALTER ROLE saas_owner PASSWORD :'owner_password';
ALTER ROLE saas_app PASSWORD :'app_password';
EOSQL
