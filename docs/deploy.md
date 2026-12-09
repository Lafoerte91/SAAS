# Выкладка на сервер

Инструкция для владельца (TASK-026). Команды копируйте целиком. Где написано `ДОМЕН`, `ВАША@ПОЧТА` и т. п., подставьте своё.

> **Не проверено на настоящем сервере.** Файлы выкладки (`Dockerfile`, `docker-compose.prod.yml`, `deploy/Caddyfile`, `deploy/backup.sh`) написаны и проверены только чтением: на машине разработки нет Docker. Первый запуск по этой инструкции и есть проверка (часть Б задачи TASK-026). Если на каком-то шаге ошибка, пришлите её текст целиком.

## Что получится

Один сервер, один домен с HTTPS, например `app.example.ru`:

- `https://ДОМЕН/` — кабинет;
- `https://ДОМЕН/api/...` — сервер (API кабинета, виджет, вебхуки Telegram);
- `https://ДОМЕН/api/widget.js` — скрипт виджета для сайтов клиентов.

На сервере работают четыре контейнера (контейнер — отдельная программа со всем нужным внутри):

| Контейнер | Что делает |
|---|---|
| `db` | база PostgreSQL |
| `migrate` | при каждом запуске обновляет базу и завершается |
| `app` | сервер приложения |
| `proxy` | Caddy: принимает запросы из интернета, сам получает сертификат HTTPS |

## 1. Что заказать

- **VPS** (виртуальный сервер) у российского хостинга, сервер должен находиться в России (ТЗ, раздел 12: данные посетителей хранятся в РФ): Ubuntu 24.04, 2 ГБ памяти, 2 ядра, от 30 ГБ диска. Хостинг пришлёт IP-адрес и пароль пользователя `root`.
- **Домен** или поддомен, например `app.example.ru`.
- **Почта** для Let's Encrypt (бесплатные сертификаты HTTPS): туда приходят письма, если с сертификатом что-то не так.

## 2. Запись DNS

В панели, где куплен домен, добавьте запись:

| Тип | Имя | Значение |
|---|---|---|
| A | `app` (или `@` для самого домена) | IP-адрес сервера |

Запись начинает работать от нескольких минут до нескольких часов. Проверить на своём компьютере (PowerShell): `nslookup ДОМЕН` — в ответе должен быть IP сервера. Без этого HTTPS не включится.

## 3. Вход на сервер

На своём компьютере откройте PowerShell:

```
ssh root@IP_СЕРВЕРА
```

На вопрос `Are you sure you want to continue connecting` ответьте `yes`, затем введите пароль от хостинга (при вводе он не виден). Все команды ниже выполняются на сервере.

### Вход по ключу вместо пароля

Пароль root можно подобрать, ключ SSH (файл на вашем компьютере) — нет. Сделайте это один раз, сразу после первого входа. Шаги не проверены на настоящем сервере (часть Б), поэтому не пропускайте проверку в шаге 3.

1. На своём компьютере (новое окно PowerShell, не на сервере) создайте ключ, если его ещё нет. На вопросы отвечайте Enter:

```
ssh-keygen -t ed25519
```

2. Скопируйте открытую часть ключа на сервер (спросит пароль от хостинга в последний раз):

```
type $env:USERPROFILE\.ssh\id_ed25519.pub | ssh root@IP_СЕРВЕРА "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
```

3. Проверьте: в новом окне PowerShell `ssh root@IP_СЕРВЕРА` должен пустить **без пароля**. Пока не пускает, дальше не идите: иначе можно потерять доступ к серверу.

4. Только после успешной проверки, на сервере, запретите вход по паролю:

```
echo 'PasswordAuthentication no' > /etc/ssh/sshd_config.d/00-saas.conf && systemctl restart ssh
```

Старое окно с сервером не закрывайте, пока ещё раз не проверите вход из нового окна. Файл ключа `id_ed25519` в папке `.ssh` вашего пользователя храните как пароль: без него на сервер не попасть (запасной путь — консоль в личном кабинете хостинга).

## 4. Подготовка сервера

Обновления системы:

```
apt update && apt upgrade -y
```

Файл подкачки на 2 ГБ (запасная память на диске; без него сборка на сервере с 2 ГБ памяти может упасть):

```
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

Брандмауэр (пускает на сервер только SSH, HTTP и HTTPS):

```
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443 && ufw --force enable
```

## 5. Установка Docker

Docker — программа, которая запускает контейнеры. Команды из официальной инструкции Docker для Ubuntu:

```
apt install -y ca-certificates curl git
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
tee /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
apt update
apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
```

Проверка: `docker compose version` печатает номер версии.

## 6. Копирование проекта

```
git clone АДРЕС_РЕПОЗИТОРИЯ /opt/saas
cd /opt/saas
```

`АДРЕС_РЕПОЗИТОРИЯ` — адрес репозитория на GitHub (кнопка Code → HTTPS). Репозиторий открытый, логин и пароль не нужны.

## 7. Файл настроек `.env`

Все секреты живут только в файле `/opt/saas/.env` на сервере.

```
cd /opt/saas
cp .env.production.example .env
chmod 600 .env
```

Создайте секреты. Каждая команда печатает новое случайное значение — скопируйте его:

| Строка в `.env` | Команда |
|---|---|
| `POSTGRES_PASSWORD` | `openssl rand -hex 24` |
| `SAAS_OWNER_PASSWORD` | `openssl rand -hex 24` |
| `SAAS_APP_PASSWORD` | `openssl rand -hex 24` |
| `BOT_TOKEN_ENCRYPTION_KEY` | `openssl rand -hex 32` |

Откройте файл в редакторе:

```
nano .env
```

Заполните:

- `DOMAIN` — домен без `https://`, например `app.example.ru`;
- `ACME_EMAIL` — почта для Let's Encrypt;
- `SERVICE_NAME` — название сервиса в письмах (можно оставить пустым);
- `POSTGRES_USER` — например `saas_admin`; `POSTGRES_DB` — например `saas`;
- четыре секрета из таблицы выше.

Сохранить: `Ctrl+O`, `Enter`; выйти: `Ctrl+X`.

**Сразу сохраните копию `.env`** (раздел 12).

## 8. Первый запуск

```
cd /opt/saas
docker compose -f docker-compose.prod.yml up -d --build
```

Первая сборка идёт 5–15 минут. Потом проверьте состояние:

```
docker compose -f docker-compose.prod.yml ps -a
```

Должно быть: `db`, `app`, `proxy` — `Up` (у `app` и `db` ещё `healthy`), `migrate` — `Exited (0)`. Если `migrate` завершился с другим числом или `app` перезапускается, смотрите раздел 11.

## 9. Первый пользователь

Пока не подключён сервис писем, регистрация через сайт не завершится (письмо подтверждения не уйдёт). Первого пользователя создаёт команда:

```
cd /opt/saas
docker compose -f docker-compose.prod.yml exec app npm run create-user --workspace @saas/api -- --email ВАША@ПОЧТА
```

Команда попросит пароль (не меньше 10 символов). Наберите его и нажмите `Enter`. Пароль виден на экране, пока вы его набираете, но в историю команд и в журналы не попадает. В конце будет строка `Пользователь создан`.

## 10. Проверка

1. Сервер жив:

   ```
   curl -s https://ДОМЕН/health
   ```

   Ответ: `{"status":"ok"}`.

2. Откройте в браузере `https://ДОМЕН/`, войдите почтой и паролем из раздела 9. Должен открыться кабинет.

3. Адрес `http://ДОМЕН/` (без s) сам переходит на `https://`.

## 11. Журналы и что делать при сбое

Журналы (последние 100 строк):

```
cd /opt/saas
docker compose -f docker-compose.prod.yml logs --tail 100 app
```

Вместо `app` подставьте `proxy`, `db` или `migrate`. Смотреть в реальном времени: добавьте `-f`, выход `Ctrl+C`.

| Что видно | Что делать |
|---|---|
| Сайт не открывается, в журнале `proxy` ошибки про certificate / ACME | Проверьте запись DNS (раздел 2) и что открыты порты 80 и 443 (раздел 4). После исправления: `docker compose -f docker-compose.prod.yml restart proxy` |
| `app` перезапускается, в журнале `Неверные настройки сервера` | В строках ниже названа переменная. Исправьте `.env`, затем `docker compose -f docker-compose.prod.yml up -d` |
| `app` пишет `сборка кабинета не найдена` | Пересоберите: `docker compose -f docker-compose.prod.yml up -d --build` |
| `migrate` завершился не с 0 | Пришлите разработчикам журнал `migrate` целиком |
| Всё было хорошо и перестало | `docker compose -f docker-compose.prod.yml restart`, затем `ps -a` (раздел 8) |
| Кончилось место на диске | `df -h` показывает место; `docker image prune -f` удаляет старые версии образов |

Журналы контейнеров ограничены (5 файлов по 10 МБ), диск ими не переполнится.

## 12. Никогда не менять `BOT_TOKEN_ENCRYPTION_KEY`

Этим ключом зашифрованы токены ботов клиентов в базе.

- **Не меняйте его**, даже если кажется, что так безопаснее: со сменой ключа все подключённые боты перестанут работать, клиентам придётся подключать их заново.
- **Не теряйте его**: без ключа резервная копия базы бесполезна для ботов.
- Пароли `SAAS_OWNER_PASSWORD` и `SAAS_APP_PASSWORD` тоже не меняйте в `.env` после первого запуска: база запомнила их при первом запуске, новые значения в `.env` её не изменят, и сервер перестанет входить в базу.

**Копия `.env`.** Сразу после заполнения скопируйте содержимое файла в менеджер паролей (например, KeePass или Bitwarden):

```
cat /opt/saas/.env
```

Не пересылайте `.env` почтой и в мессенджерах, не кладите в репозиторий. Если файл или его копия попали к постороннему — сообщите разработчикам.

## 13. Резервные копии базы

Копию делает скрипт `deploy/backup.sh`: он сохраняет базу в папку `/var/backups/saas` и удаляет копии старше 14 дней.

Проверить вручную:

```
sh /opt/saas/deploy/backup.sh
ls -lh /var/backups/saas
```

Каждый день в 03:17 по расписанию (откроется редактор расписания; в первый раз выберите `nano`):

```
crontab -e
```

Добавьте в конец строку, сохраните (`Ctrl+O`, `Enter`, `Ctrl+X`):

```
17 3 * * * sh /opt/saas/deploy/backup.sh >> /var/log/saas-backup.log 2>&1
```

Копии на том же сервере не спасут, если пропадёт сам сервер. Раз в неделю скачивайте свежую копию к себе (PowerShell на своём компьютере):

```
scp root@IP_СЕРВЕРА:/var/backups/saas/ИМЯ_ФАЙЛА.dump .
```

Имена файлов покажет `ls -lh /var/backups/saas` на сервере. Копия содержит данные клиентов: храните её так же бережно, как `.env`.

### Восстановление из копии

Восстановление заменяет всё содержимое базы данными из копии.

```
cd /opt/saas
docker compose -f docker-compose.prod.yml stop proxy app
docker compose -f docker-compose.prod.yml exec -T db sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --single-transaction' < /var/backups/saas/ИМЯ_ФАЙЛА.dump
docker compose -f docker-compose.prod.yml up -d
```

На новом сервере: пройдите разделы 3–7 с **той же копией `.env`**, запустите только базу `docker compose -f docker-compose.prod.yml up -d db`, подождите минуту, выполните строку с `pg_restore` выше (файл копии сначала загрузите на сервер командой `scp`), затем `docker compose -f docker-compose.prod.yml up -d --build`.

## 14. Обновление версии

Когда разработчики сообщат о новой версии:

```
cd /opt/saas
sh deploy/backup.sh
git pull
docker compose -f docker-compose.prod.yml up -d --build
docker image prune -f
```

Перед обновлением делается копия базы. При запуске `migrate` сам обновит базу, потом перезапустится `app`; на время перезапуска (около минуты) сайт может не отвечать. После обновления — проверка из раздела 10.
