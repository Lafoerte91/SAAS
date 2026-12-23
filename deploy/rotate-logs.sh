#!/bin/sh
# Срок журналов app и proxy: не больше 30 дней (решение владельца от 2026-12-09, TASK-034).
# Инструкция: docs/deploy.md, раздел 11.
# Запуск вручную из любой папки:  sh /opt/saas/deploy/rotate-logs.sh
# По расписанию: строка в crontab root (crontab -e), 1-го и 15-го числа в 04:40:
#   40 4 1,15 * * sh /opt/saas/deploy/rotate-logs.sh >> /var/log/saas-rotate-logs.log 2>&1
#
# Почему так: Docker (драйвер json-file) ограничивает журнал контейнера только объёмом,
# срока хранения у него нет. Журнал удаляется вместе с контейнером, поэтому app и proxy
# пересоздаются из тех же образов раз в две недели: журналу не больше 17 дней.
# Сайт при этом не отвечает несколько секунд (app закрывается корректно, src/shutdown.ts);
# Telegram повторяет недоставленные вебхуки сам.
# Почему не journald с MaxRetentionSec: это настройка всего журнала сервера, она изменила бы
# срок хранения журналов соседних служб.
set -eu

# Папка проекта: на уровень выше папки этого скрипта.
PROJECT_DIR=$(cd "$(dirname "$0")/.." && pwd)
cd "$PROJECT_DIR"

# --no-deps: база и migrate не трогаются. Образы не пересобираются (нет --build).
docker compose -f docker-compose.prod.yml up -d --no-deps --force-recreate app proxy
echo "$(date '+%Y-%m-%d %H:%M:%S') app и proxy пересозданы, прежние журналы удалены"
