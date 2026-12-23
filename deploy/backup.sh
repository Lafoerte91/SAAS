#!/bin/sh
# Резервная копия базы боевого сервера (TASK-026, инструкция: docs/deploy.md, раздел 13).
# Запуск вручную из любой папки:  sh /opt/saas/deploy/backup.sh
# По расписанию: строка в crontab (crontab -e), каждый день в 03:17:
#   17 3 * * * sh /opt/saas/deploy/backup.sh >> /var/log/saas-backup.log 2>&1
#
# Копия делается командой pg_dump внутри контейнера базы, в своём формате (-Fc):
# её восстанавливает pg_restore. Копии старше KEEP_DAYS дней удаляются.
set -eu

# Папка проекта: на уровень выше папки этого скрипта.
PROJECT_DIR=$(cd "$(dirname "$0")/.." && pwd)
BACKUP_DIR=${BACKUP_DIR:-/var/backups/saas}
KEEP_DAYS=${KEEP_DAYS:-14}

# Копия содержит данные клиентов: файлы доступны только владельцу (root).
umask 077
mkdir -p "$BACKUP_DIR"
# Сервер общий: папка закрыта от других пользователей, даже если её создали раньше
# с другими правами (umask действует только на новые файлы и папки).
chmod 700 "$BACKUP_DIR"

FILE="$BACKUP_DIR/saas-$(date +%Y%m%d-%H%M%S).dump"
cd "$PROJECT_DIR"
# Сначала во временный файл: оборванная копия не выглядит как готовая.
# При сбое временный файл удаляется (после mv его уже нет, rm -f ничего не делает).
trap 'rm -f "$FILE.part"' EXIT
docker compose -f docker-compose.prod.yml exec -T db \
  sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$FILE.part"
mv "$FILE.part" "$FILE"

find "$BACKUP_DIR" -name 'saas-*.dump' -mtime +"$KEEP_DAYS" -delete
echo "$(date '+%Y-%m-%d %H:%M:%S') копия готова: $FILE"
