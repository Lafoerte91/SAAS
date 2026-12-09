# syntax=docker/dockerfile:1
#
# Образы выкладки (TASK-026). Из одного файла собираются два итоговых образа:
#   app    сервер приложения: API, скрипт виджета, вебхуки и собранный кабинет
#          (docker build --target app). Им же запускается команда migrate.
#   proxy  обратный прокси Caddy: HTTPS с автоматическим сертификатом, предел частоты
#          и размера запроса (docker build --target proxy).
# Сборку запускает docker compose -f docker-compose.prod.yml (инструкция: docs/deploy.md).
#
# Версии образов точные: обновление идёт осознанно, правкой этого файла.

ARG NODE_IMAGE=node:22.23.5-alpine
ARG CADDY_VERSION=2.11.9

# ---------- 1. Все зависимости, включая нужные только для сборки ----------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
# Сначала только описания пакетов: пока они не менялись, Docker берёт этот слой из кеша.
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/cabinet/package.json apps/cabinet/
COPY apps/widget/package.json apps/widget/
COPY packages/shared/package.json packages/shared/
# npm ci ставит ровно то, что записано в package-lock.json.
RUN npm ci

# ---------- 2. Сборка кабинета и скрипта виджета ----------
FROM deps AS build
COPY . .
RUN npm run build --workspace apps/cabinet \
 && npm run build --workspace apps/widget

# ---------- 3. Образ сервера приложения ----------
FROM ${NODE_IMAGE} AS app
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/cabinet/package.json apps/cabinet/
COPY apps/widget/package.json apps/widget/
COPY packages/shared/package.json packages/shared/
# Только зависимости для работы, без инструментов сборки и тестов.
# --ignore-scripts: у зависимостей для работы нет скриптов установки (проверено по
# package-lock.json), а чужой код при установке не выполняется.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
# Код сервера запускается без сборки: Node сам стирает типы TypeScript
# (--experimental-strip-types, почему так: apps/api/tsconfig.json).
COPY apps/api/src apps/api/src
COPY apps/api/db-init apps/api/db-init
COPY packages/shared/src packages/shared/src
COPY --from=build /app/apps/cabinet/dist apps/cabinet/dist
COPY --from=build /app/apps/widget/dist apps/widget/dist
# Файлы выше принадлежат root, процесс работает пользователем node (он есть в образе node):
# сервер не может изменить ни свой код, ни сборку кабинета, ни скрипт виджета,
# который выполняется на сайтах всех клиентов (security TASK-023, «на заметку» п. 1).
USER node
EXPOSE 3000
# Проверка «жив ли сервер»: wget есть в образе alpine (busybox).
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:3000/health || exit 1
# Сразу node, а не npm run start: так сигнал SIGTERM от docker stop приходит самому серверу,
# и он закрывается корректно (src/shutdown.ts). Команда та же, что в npm run start.
CMD ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "apps/api/src/server.ts"]

# ---------- 4. Caddy с модулем предела частоты ----------
# В стандартном Caddy предела частоты нет, модуль caddy-ratelimit добавляется сборкой
# (способ из описания официального образа caddy, раздел «Adding custom Caddy modules»).
# Версия модуля точная: последний коммит ветки master на 2026-06-12.
FROM caddy:${CADDY_VERSION}-builder AS caddy-build
RUN xcaddy build \
    --with github.com/mholt/caddy-ratelimit@v0.1.1-0.20260612195517-5625512f24f6

# ---------- 5. Образ обратного прокси ----------
FROM caddy:${CADDY_VERSION} AS proxy
COPY --from=caddy-build /usr/bin/caddy /usr/bin/caddy
COPY deploy/Caddyfile /etc/caddy/Caddyfile
