# Telegram Bot API: конспект для модуля аналитики подписок

Дата конспекта: 2026-11-11. Версия Bot API на момент чтения: 10.4 (от 9 ноября 2026, раздел Recent changes на https://core.telegram.org/bots/api#recent-changes).

Источники (только официальная документация):

- https://core.telegram.org/bots/api
- https://core.telegram.org/bots/features
- https://core.telegram.org/bots/webhooks
- https://core.telegram.org/bots/faq
- https://core.telegram.org/widgets/login (то же содержимое отдаёт https://core.telegram.org/bots/telegram-login)
- https://core.telegram.org/widgets/login-legacy (архивная страница старого виджета)

Всё, чего в этих страницах нет, помечено «в документации не указано» и вынесено в раздел «Вопросы без ответа».

Термины:

- Вебхук: адрес нашего сервера, на который Telegram сам присылает события.
- Update: одно событие от Telegram (сообщение, вступление в канал и т. д.).
- Пригласительная ссылка (invite link): ссылка вида `t.me/+xxxx`, по которой человек вступает в канал.

---

## 1. Пригласительные ссылки

### createChatInviteLink
https://core.telegram.org/bots/api#createchatinvitelink

Создаёт дополнительную (не основную) ссылку. Возвращает объект `ChatInviteLink`.

| Параметр | Тип | Что значит |
|---|---|---|
| `chat_id` | Integer или String | id чата или `@username` канала. Обязательный |
| `name` | String | Название ссылки, 0-32 символа |
| `expire_date` | Integer | Момент истечения, Unix-время |
| `member_limit` | Integer | Сколько человек одновременно могут быть участниками, вступив по этой ссылке; 1-99999 |
| `creates_join_request` | Boolean | Если True, вступление идёт через заявку, которую одобряет администратор. Вместе с `member_limit` указывать нельзя |

Следствие для нас: метку источника в `name` можно класть только короткую (до 32 символов). Длинные UTM-параметры надо хранить у себя в базе, а в `name` держать короткий код.

### editChatInviteLink
https://core.telegram.org/bots/api#editchatinvitelink

Меняет неосновную ссылку, **созданную этим же ботом**. Параметры: `chat_id`, `invite_link` (обязательные), `name` (0-32), `expire_date`, `member_limit` (1-99999), `creates_join_request`. Возвращает `ChatInviteLink`.

### revokeChatInviteLink
https://core.telegram.org/bots/api#revokechatinvitelink

Отзывает ссылку, созданную ботом. Параметры: `chat_id`, `invite_link`. Если отозвать основную ссылку, автоматически создаётся новая. Возвращает отозванную `ChatInviteLink`.

### Права бота
Во всех трёх методах формулировка одна: бот должен быть администратором чата и иметь «соответствующие права администратора» (appropriate administrator rights). Название конкретного права в описании этих трёх методов **не указано**.

Косвенные данные из той же страницы:

- право `can_invite_users` описано как «разрешено приглашать новых пользователей в чат» (https://core.telegram.org/bots/api#chatmemberadministrator);
- для `approveChatJoinRequest`, `declineChatJoinRequest`, `createChatSubscriptionInviteLink` и для получения `chat_join_request` прямо назван `can_invite_users`.

Вывод: по смыслу нужно `can_invite_users`, но для create/edit/revoke это наше предположение по документации. Проверено вживую 2026-11-26: с `can_invite_users` ссылки создаются, см. «Проверено вживую».

### Чужие ссылки
- Каждый администратор создаёт свои ссылки; бот не может работать со ссылками других администраторов (примечание в https://core.telegram.org/bots/api#exportchatinvitelink).
- В объекте `ChatInviteLink` для ссылки, созданной другим администратором, вторая часть ссылки заменяется на «…» (поле `invite_link`, https://core.telegram.org/bots/api#chatinvitelink).

### Объект ChatInviteLink
https://core.telegram.org/bots/api#chatinvitelink

Поля: `invite_link`, `creator`, `creates_join_request`, `is_primary`, `is_revoked`, `name`, `expire_date`, `member_limit`, `pending_join_request_count`, `subscription_period`, `subscription_price`.

### Лимит на количество ссылок на один чат
**В документации не указано.** Ни в описании методов, ни в FAQ, ни в features нет числа «максимум N ссылок на чат» и нет отдельного лимита частоты вызова `createChatInviteLink`. Живая проверка 2026-11-26 показала, что лимит частоты есть (ответ 429), см. «Проверено вживую». Потолок числа ссылок остаётся неизвестным, см. «Вопросы без ответа».

---

## 2. Событие chat_member (ChatMemberUpdated)

### Когда приходит
https://core.telegram.org/bots/api#update, поле `chat_member`

- Приходит при изменении статуса участника чата.
- Условия из документации: бот должен быть администратором чата и должен **явно** указать `"chat_member"` в `allowed_updates`.
- Конкретное право администратора для получения `chat_member` не названо, сказано только «администратор».
- Отдельной оговорки про каналы нет: написано «в чате», исключений для каналов не указано. Прямой фразы «приходит для каналов» тоже нет.

### allowed_updates
https://core.telegram.org/bots/api#setwebhook, параметр `allowed_updates`

- По умолчанию (пустой список) приходят все типы, **кроме** `chat_member`, `message_reaction`, `message_reaction_count`.
- Значит, список надо задавать явно, например: `["message", "my_chat_member", "chat_member", "chat_join_request", "callback_query"]`.
- Если параметр не передан, действует прошлая настройка.
- Настройка не действует на события, созданные до вызова, поэтому короткое время могут приходить ненужные типы.

### Поля ChatMemberUpdated
https://core.telegram.org/bots/api#chatmemberupdated

| Поле | Что значит |
|---|---|
| `chat` | Чат |
| `from` | Кто совершил действие |
| `date` | Время, Unix |
| `old_chat_member` | Прежнее состояние участника (`ChatMember`) |
| `new_chat_member` | Новое состояние участника (`ChatMember`) |
| `invite_link` | Необязательное. Ссылка (`ChatInviteLink`), по которой человек вступил; только для событий вступления по ссылке |
| `via_join_request` | Необязательное. True, если человек вступил через **прямую заявку без пригласительной ссылки** и был одобрен администратором |
| `via_chat_folder_invite_link` | Необязательное. True, если вступил по ссылке на папку чатов |

Важно: `via_join_request` по документации означает заявку без ссылки. Источник в этом случае определить нельзя. То же для `via_chat_folder_invite_link` и для вступления через публичный `@username` (поля `invite_link` не будет).

### Как узнать об отписке
https://core.telegram.org/bots/api#chatmember

Статусы участника: `ChatMemberOwner`, `ChatMemberAdministrator`, `ChatMemberMember`, `ChatMemberRestricted`, `ChatMemberLeft` (status `left`), `ChatMemberBanned` (status `kicked`).

Отписка: в `chat_member` пришло `new_chat_member.status = "left"` (ушёл сам) или `"kicked"` (забанен), а в `old_chat_member` был статус участника. Отдельного события «отписался» нет, определяем по переходу статуса.

---

## 3. Заявки на вступление (chat_join_request)

### Когда приходит
https://core.telegram.org/bots/api#update, поле `chat_join_request`

Чтобы получать эти события, боту нужно право администратора `can_invite_users`.

### Поля ChatJoinRequest
https://core.telegram.org/bots/api#chatjoinrequest

| Поле | Что значит |
|---|---|
| `chat` | Чат, куда подана заявка |
| `from` | Пользователь, подавший заявку |
| `user_chat_id` | id личного чата с этим пользователем. До 52 значащих бит: хранить как 64-битное целое (в TypeScript обычный `number` подходит, в базе `BIGINT`) |
| `date` | Время заявки, Unix |
| `bio` | Необязательное. «О себе» пользователя |
| `invite_link` | Необязательное. Ссылка, по которой подана заявка |
| `query_id` | Необязательное. Только для ботов, назначенных обрабатывать заявки (см. ниже) |

### Формулировка про личные сообщения
Поле `user_chat_id`, пересказ близко к тексту: бот может использовать этот идентификатор **в течение 5 минут**, чтобы отправлять сообщения, **пока заявка не обработана**, **при условии, что с пользователем не связался другой администратор**.

Оригинал (одна фраза): "The bot can use this identifier for 5 minutes to send messages until the join request is processed, assuming no other administrator contacted the user." (https://core.telegram.org/bots/api#chatjoinrequest)

Три условия окна:

1. не больше 5 минут с момента заявки;
2. заявка ещё не одобрена и не отклонена;
3. другой администратор не написал пользователю.

Практический вывод: подарок (лид-магнит) надо отправлять **до** вызова `approveChatJoinRequest`, сразу по получении события.

### approveChatJoinRequest / declineChatJoinRequest
https://core.telegram.org/bots/api#approvechatjoinrequest, https://core.telegram.org/bots/api#declinechatjoinrequest

Параметры у обоих: `chat_id`, `user_id`. Бот должен быть администратором с правом `can_invite_users`. Возвращают True.

### Может ли бот писать после одобрения, если человек не нажал Start
**В документации не указано.** Единственное описанное окно: 5 минут до обработки заявки. Что происходит с правом писать после одобрения, документация не говорит. Общего правила «бот не может первым написать пользователю» в прочитанных страницах в явном виде тоже нет. Считаем, что после одобрения писать нельзя, пока пользователь сам не откроет бота, и проверяем на практике.

Способы получить право писать, которые в документации есть:

- вход на сайте через Telegram с запросом доступа: область `telegram:bot_access` в новом входе (https://core.telegram.org/widgets/login#available-scopes) или галочка «to send messages from your bot» в старом виджете (https://core.telegram.org/widgets/login-legacy);
- пользователь сам нажимает Start в боте (https://core.telegram.org/bots/features, раздел про команды: кнопка Start при первом открытии чата).

### Новое в Bot API 10.4 (ноябрь 2026), связанное с заявками
- `ChatJoinRequest.query_id`: приходит только боту, назначенному обработчиком заявок. Если поле есть, бот обязан за 10 секунд вызвать `sendChatJoinRequestWebApp` или `answerChatJoinRequestQuery` (https://core.telegram.org/bots/api#chatjoinrequest).
- `answerChatJoinRequestQuery`: параметр `result` = `approve`, `decline` или `queue` (оставить решение другим администраторам) (https://core.telegram.org/bots/api#answerchatjoinrequestquery).
- `sendChatJoinRequestWebApp`: показать пользователю мини-приложение до решения по заявке (https://core.telegram.org/bots/api#sendchatjoinrequestwebapp).
- `User.supports_join_request_queries` (только в `getMe`) и `ChatFullInfo.guard_bot` (бот, обрабатывающий заявки в чате).
- Право `can_send_welcome_messages`: «управлять приветственными сообщениями чата или отправлять их напрямую, если это бот» (https://core.telegram.org/bots/api#chatmemberadministrator). Метода для отправки приветственных сообщений на странице нет, как этим пользоваться, **в документации не указано**.

---

## 4. Вебхуки

### setWebhook
https://core.telegram.org/bots/api#setwebhook

| Параметр | Что значит |
|---|---|
| `url` | HTTPS-адрес. Пустая строка снимает вебхук |
| `certificate` | Свой сертификат (для самоподписанных) |
| `ip_address` | Фиксированный IP вместо DNS |
| `max_connections` | Одновременных соединений, 1-100, по умолчанию 40 |
| `allowed_updates` | Список типов событий, см. раздел 2 |
| `drop_pending_updates` | True: выбросить накопившиеся события |
| `secret_token` | Секрет, 1-256 символов, только `A-Z a-z 0-9 _ -` |

### Проверка, что запрос от Telegram
- Если задан `secret_token`, каждый запрос вебхука содержит заголовок `X-Telegram-Bot-Api-Secret-Token` с этим значением. Сервер обязан сверять заголовок и отклонять запрос при несовпадении (https://core.telegram.org/bots/api#setwebhook).
- FAQ дополнительно советует секретный путь в URL (https://core.telegram.org/bots/faq, вопрос про проверку источника вебхука).
- Telegram шлёт запросы из подсетей `149.154.160.0/20` и `91.108.4.0/22`, можно ограничить доступ по ним (https://core.telegram.org/bots/webhooks#the-short-version).

### Порты и требования к серверу
https://core.telegram.org/bots/webhooks#the-short-version, https://core.telegram.org/bots/api#setwebhook (Notes)

- Порты: 443, 80, 88, 8443. Другие не работают.
- Только IPv4, IPv6 для вебхуков не поддерживается.
- Только HTTPS, TLS 1.2 и выше.
- CN или SAN сертификата должен совпадать с доменом; нужна полная цепочка промежуточных сертификатов.
- Редиректы не поддерживаются; wildcard-сертификаты могут не поддерживаться (https://core.telegram.org/bots/faq, раздел про проблемы с вебхуками).
- Пока стоит вебхук, `getUpdates` не работает.

### Повторы и ошибки
- Неуспешным считается ответ с HTTP-кодом не 2XX. Telegram повторяет запрос и сдаётся «после разумного числа попыток» (https://core.telegram.org/bots/api#setwebhook). Точное число попыток, интервалы и таймаут ответа **в документации не указаны**.
- `update_id` позволяет отбрасывать повторные события и восстанавливать порядок (https://core.telegram.org/bots/api#update). Нужна идемпотентность: обработка одного события дважды не должна давать двойной результат. Решение: уникальный ключ `(source, bot_id, update_id)` в базе, как в ТЗ (раздел 9): номера у разных ботов независимы, а после недели тишины номер выбирается случайно, поэтому один `update_id` ключом быть не может, и срок хранения сырых событий ограничен.
- Если новых событий не было неделю, следующий `update_id` выбирается случайно, не по порядку.
- Диагностика: `getWebhookInfo` возвращает `pending_update_count`, `last_error_date`, `last_error_message`, `allowed_updates` (https://core.telegram.org/bots/api#webhookinfo).
- В ответ на вебхук можно сразу вернуть вызов метода в теле ответа, но результат вызова узнать нельзя (https://core.telegram.org/bots/faq).

---

## 5. Лимиты отправки

https://core.telegram.org/bots/faq, раздел «Broadcasting to Users»

- В один чат: не больше 1 сообщения в секунду. Короткие всплески допускаются, затем ошибка 429.
- В группе: не больше 20 сообщений в минуту.
- Массовая рассылка: около 30 сообщений в секунду на бота.
- Платные рассылки (включаются в @BotFather): до 1000 сообщений в секунду, 0.1 Stars за каждое сообщение сверх бесплатных 30 в секунду. Условия: минимум 100 000 Stars на балансе бота и 100 000 активных пользователей в месяц. Плата берётся только за доставленные сообщения.
- Без платных рассылок совет документации: растягивать рассылку на 8-12 часов.

### Код 429 и retry_after
- При превышении приходит ошибка 429 (FAQ, там же).
- В ответе об ошибке может быть поле `parameters` типа `ResponseParameters`; его поле `retry_after` содержит число секунд, которое надо подождать перед повтором (https://core.telegram.org/bots/api#responseparameters, https://core.telegram.org/bots/api#making-requests).
- Документация предупреждает, что содержимое `error_code` может меняться в будущем.

Важно для общего бота: лимит ~30 в секунду общий на весь бот, то есть на всех клиентов сервиса сразу. Отдельных лимитов на методы управления чатом (`createChatInviteLink`, `approveChatJoinRequest`) **в документации не указано**. Вживую: у `createChatInviteLink` лимит частоты есть, см. «Проверено вживую».

---

## 6. Вход через Telegram на сайте

Документация описывает два способа. Страница https://core.telegram.org/widgets/login теперь описывает **новый** способ (библиотека Telegram Login и OpenID Connect), а старый виджет перенесён в архив: https://core.telegram.org/widgets/login-legacy.

### 6.1. Новый способ: Telegram Login + OpenID Connect (актуальный)
https://core.telegram.org/widgets/login

OpenID Connect (OIDC): стандартный протокол входа, где сайт получает подписанный токен с данными пользователя.

Настройка:

- В мини-приложении @BotFather выбрать бота, раздел Login Widget, добавить Allowed URLs: адреса сайта, где стоит кнопка, и адреса возврата (redirect URI). Telegram обрабатывает вход только для заранее зарегистрированных адресов.
- Там же выдаются Client ID и Client Secret. Client Secret хранить только в переменных окружения.

Поток (Authorization Code Flow с PKCE):

1. Пользователь идёт на `https://oauth.telegram.org/auth` с параметрами `client_id`, `redirect_uri`, `response_type=code`, `scope`, `state`, `code_challenge`, `code_challenge_method=S256`.
2. После согласия возвращается на `redirect_uri` с параметром `code`.
3. Сервер меняет `code` на токены: POST `https://oauth.telegram.org/token`, Basic-авторизация `client_id:client_secret`, поля `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `code_verifier`.
4. В ответе `access_token`, `token_type`, `expires_in`, `id_token`.

Области доступа (scope):

| Scope | Что даёт |
|---|---|
| `openid` | Обязательный. `sub`, `iss`, `iat`, `exp` |
| `profile` | `id`, `name`, `preferred_username`, `picture` |
| `phone` | `phone_number` (с согласия пользователя) |
| `telegram:bot_access` | Бот получает право писать пользователю в личку после входа |

Проверка `id_token` (это JWT, подписанный токен):

1. взять открытые ключи с `https://oauth.telegram.org/.well-known/jwks.json`;
2. проверить подпись (по умолчанию RS256; в BotFather можно сменить на ES256, EdDSA, ES256K);
3. проверить, что `iss` равен `https://oauth.telegram.org`, `aud` равен id бота, срок `exp` не истёк.

Дополнительно:

- Адрес автонастройки: `https://oauth.telegram.org/.well-known/openid-configuration`.
- Отдельной точки UserInfo нет, все данные лежат в `id_token`.
- JS-библиотека: `Telegram.Login.init`, `Telegram.Login.open`, `Telegram.Login.auth`; параметры `client_id`, `scope` (`profile`, `phone`, `write`), `lang`, `nonce`. `nonce` защищает от повторного использования токена.
- Библиотека работает через всплывающее окно: заголовок `Cross-Origin-Opener-Policy: same-origin` на сайте ломает вход, нужен `same-origin-allow-popups`.
- Поддержка по вопросам OIDC: @BotSupport с хэштегом #oidc.

### 6.2. Старый виджет (архив)
https://core.telegram.org/widgets/login-legacy

- Привязка домена: команда `/setdomain` в @BotFather.
- Данные после входа: `id`, `first_name`, `last_name`, `username`, `photo_url`, `auth_date`, `hash`. Приходят либо параметрами при редиректе на `data-auth-url`, либо объектом в функцию `data-onauth`.
- Опция «Request Access: to send messages from your bot».

Алгоритм проверки `hash`:

1. Собрать data-check-string: все полученные поля, кроме `hash`, в виде `key=<value>`, отсортированные по алфавиту, через перевод строки `\n`.
2. Ключ: `secret_key = SHA256(<bot_token>)` (сырые байты хэша).
3. Посчитать `HMAC_SHA256(data_check_string, secret_key)`, перевести в hex.
4. Сравнить с `hash`. Совпало: данные от Telegram.

Проверка `auth_date`: документация советует дополнительно проверять это поле (Unix-время входа), чтобы не принимать устаревшие данные. Допустимый возраст **в документации не указан**, выбираем сами.

Раздел Web Login в https://core.telegram.org/bots/features#web-login по-прежнему упоминает `/setdomain`, то есть в документации сейчас два описания рядом.

---

## 7. Как бот узнаёт, что его сделали администратором, и как проверить права

### my_chat_member
https://core.telegram.org/bots/api#update, поле `my_chat_member`

- Приходит, когда меняется статус самого бота в чате. Объект тот же: `ChatMemberUpdated`.
- Входит в набор по умолчанию (исключены только `chat_member`, `message_reaction`, `message_reaction_count`), но при явном списке `allowed_updates` его надо перечислить.
- В личных чатах приходит только когда пользователь блокирует или разблокирует бота. Это способ узнать, что пользователь заблокировал бота.
- Бота добавили администратором: `new_chat_member.status = "administrator"`, права лежат в том же объекте `ChatMemberAdministrator`. Бота убрали: `left` или `kicked`.

### Проверка прав
- `getChatMember(chat_id, user_id)`: возвращает `ChatMember`. Для самого бота передаём его id (из `getMe`). Для других пользователей метод гарантированно работает, только если бот администратор (https://core.telegram.org/bots/api#getchatmember).
- `getChatAdministrators(chat_id)`: список администраторов. По умолчанию из ботов возвращается только текущий бот; `return_bots=True` добавляет остальных (https://core.telegram.org/bots/api#getchatadministrators).
- Права в `ChatMemberAdministrator` (https://core.telegram.org/bots/api#chatmemberadministrator): нам важны `can_invite_users` (ссылки и заявки), `can_manage_chat`, для каналов `can_post_messages`. Полный список: `can_be_edited`, `is_anonymous`, `can_manage_chat`, `can_delete_messages`, `can_manage_video_chats`, `can_restrict_members`, `can_promote_members`, `can_change_info`, `can_invite_users`, `can_post_stories`, `can_edit_stories`, `can_delete_stories`, `can_post_messages`, `can_edit_messages`, `can_pin_messages`, `can_manage_topics`, `can_manage_direct_messages`, `can_manage_tags`, `can_send_welcome_messages`.

Права могут измениться в любой момент, поэтому `my_chat_member` надо обрабатывать постоянно, а перед созданием ссылок перепроверять права.

---

## Проверено вживую (TASK-003, 2026-11-26)

Тестовый канал (приватный, `type: channel`), бот-администратор с `can_invite_users: true`, скрипт `spikes/telegram-check/check.ts` на grammY, long polling, `allowed_updates: chat_member, chat_join_request, my_chat_member`. Личные данные участников в конспект не переносятся.

В первой серии `check.ts` только печатал события: вызовов `sendMessage` и `approveChatJoinRequest` в нём ещё не было, заявку принимал администратор вручную. Они добавлены перед второй серией.

| Что делали | Что пришло боту | Вывод |
|---|---|---|
| Бота сделали администратором канала | `my_chat_member`, `new_chat_member.status = administrator`, список прав, `from` = кто добавил | Подключение канала и владелец определяются по этому событию |
| Вступление по ссылке бота без заявки | `chat_member`: `left` → `member`, есть `invite_link` с `name = test-1` и `creator` = бот | События о вступлении в каналах приходят, ссылка в событии есть (ответ на В-4) |
| Выход из канала | `chat_member`: `member` → `left`, поля `invite_link` нет | Источник ухода берём из последнего `joined`, как в ТЗ 8.3 |
| Заявка по ссылке с `creates_join_request` | `chat_join_request`: `from`, `user_chat_id`, `invite_link` с `name = test-request`, `pending_join_request_count` | Ссылка есть уже в заявке |
| Заявку принял администратор вручную | `chat_member`: `left` → `member`, `invite_link` присутствует (тот же `test-request`) | Ссылка есть и во втором событии |
| Бота убрали из администраторов | `my_chat_member`: `administrator` → `left` | Отключение канала видно |

Замечания для кода:

- В `chat_member` поле `from` это тот, кто совершил действие. При принятии заявки там администратор, а не вступивший. Подписчика брать из `new_chat_member.user`, не из `from`.
- Статус убранного бота бывает `left` и `kicked`. `left` получен, когда бота убрали из администраторов (строка таблицы выше). `kicked` наблюдался только как `old_chat_member.status` в самом первом событии повторного добавления; каким действием бот был убран в тот раз, не записано, скрипт тогда ещё не работал. Для статуса `disconnected` учитывать оба. Какое действие даёт `kicked`, не установлено.
- Вступление по заявке даёт два события (`chat_join_request`, потом `chat_member`) с одной ссылкой. Правило ТЗ «`joined` не пишется дважды» остаётся нужным для повторов.
- `update_id` идут подряд, по одному на событие.
- В событии вступления после принятия заявки администратором поля `via_join_request` в напечатанном JSON не было. Опираться на него нельзя, признак заявки берём из предшествующего `chat_join_request` и из `invite_link.creates_join_request`.

Примеры событий (настоящие, личные данные и номера `update_id` заменены, права бота сокращены; по времени первым было событие `my_chat_member`, оно приведено последним):

```json
{
  "update_id": 100000001,
  "chat_member": {
    "chat": { "id": -1001234567890, "title": "Канал", "type": "channel" },
    "from": { "id": 123, "is_bot": false, "first_name": "Имя", "username": "nick" },
    "date": 1795693057,
    "old_chat_member": { "user": { "id": 123, "is_bot": false, "first_name": "Имя", "username": "nick" }, "status": "left" },
    "new_chat_member": { "user": { "id": 123, "is_bot": false, "first_name": "Имя", "username": "nick" }, "status": "member" },
    "invite_link": {
      "invite_link": "https://t.me/+XXXX",
      "name": "test-1",
      "creator": { "id": 456, "is_bot": true, "first_name": "bot", "username": "some_bot" },
      "creates_join_request": false,
      "is_primary": false,
      "is_revoked": false
    }
  }
}
```

Уход выглядит так же, но `old_chat_member.status = member`, `new_chat_member.status = left`, поля `invite_link` нет.

```json
{
  "update_id": 100000002,
  "chat_join_request": {
    "chat": { "id": -1001234567890, "title": "Канал", "type": "channel" },
    "from": { "id": 123, "is_bot": false, "first_name": "Имя", "username": "nick", "language_code": "ru" },
    "user_chat_id": 123,
    "date": 1795693077,
    "invite_link": {
      "invite_link": "https://t.me/+XXXX",
      "name": "test-request",
      "creator": { "id": 456, "is_bot": true, "first_name": "bot", "username": "some_bot" },
      "pending_join_request_count": 1,
      "creates_join_request": true,
      "is_primary": false,
      "is_revoked": false
    }
  }
}
```

Вступление после принятия заявки: `chat_member` как в первом примере, в `from` администратор, принявший заявку, в `invite_link` та же ссылка `test-request` с `creates_join_request: true` и `pending_join_request_count: 1`.

```json
{
  "update_id": 100000000,
  "my_chat_member": {
    "chat": { "id": -1001234567890, "title": "Канал", "type": "channel" },
    "from": { "id": 789, "is_bot": false, "first_name": "Имя", "username": "admin" },
    "date": 1795692136,
    "old_chat_member": { "user": { "id": 456, "is_bot": true, "first_name": "bot", "username": "some_bot" }, "status": "kicked", "until_date": 0 },
    "new_chat_member": {
      "user": { "id": 456, "is_bot": true, "first_name": "bot", "username": "some_bot" },
      "status": "administrator",
      "can_be_edited": false,
      "can_manage_chat": true,
      "can_post_messages": true,
      "can_invite_users": true,
      "is_anonymous": false
    }
  }
}
```

Когда бота убрали из администраторов: `old_chat_member` со статусом `administrator` и правами, `new_chat_member` только с `user` и `"status": "left"`.

Вторая серия опытов (2026-11-26):

| Что делали | Результат | Вывод |
|---|---|---|
| При `chat_join_request` бот отправил сообщение на `user_chat_id`, затем вызвал `approveChatJoinRequest` | Сообщение дошло человеку, который боту раньше не писал. Заявка принята, пришёл `chat_member` со ссылкой `test-request` | Способ 1 лид-магнита (ТЗ 8.4) работает. Риск Р-6 остаётся: окно 5 минут на границе не проверялось, немедленная обработка заявок по-прежнему нужна |
| 50 вызовов `createChatInviteLink` подряд, без пауз | 20 ссылок создано, на 21-й ошибка `429: Too Many Requests: retry after 35` | Это лимит частоты, а не количества. Замер один: 20 подряд, затем 429 с `retry_after` 35. Число секунд брать из ответа, в код не зашивать |

Замечания для кода:

- Создание ссылок идёт через очередь с обработкой 429: ждать `retry_after` секунд и повторять (ТЗ, раздел 10).
- Клиент создаёт ссылки вручную по одной, поэтому лимит частоты на обычную работу не влияет. Массовое создание пачкой упрётся в него. Личных пригласительных ссылок на посетителя в ТЗ 2.1 нет: посетитель идёт по ссылке через бота.
- Общий лимит числа ссылок на канал не найден: до него не дошли. В канале сейчас больше 20 ссылок бота, ошибок количества не было.

## 8. Бот клиента: подключение, вебхук, сообщения (TASK-024)

Прочитано 2026-12-08, Bot API 10.5 (22 ноября 2026, в 10.5 метод `getMe` возвращает `BotFullInfo` вместо `User`).

### Создание бота в BotFather
Источник: https://core.telegram.org/bots/features#botfather
- Команда `/newbot`: BotFather спрашивает имя и username, затем выдаёт токен.
- Username: 5–32 символа, латиница, цифры и `_`, без учёта регистра, должен оканчиваться на `bot` (`tetris_bot`, `TetrisBot`).
- Токен вида `110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw`. Формат строго не описан, только пример. Токен даёт полное управление ботом, хранить в секрете.
- Токен утёк или потерян: команда `/token` выпускает новый.

### Запросы и ответы
Источник: https://core.telegram.org/bots/api#making-requests
- Адрес `https://api.telegram.org/bot<токен>/<метод>`, только HTTPS, GET или POST; параметры можно передать в `application/json`.
- Ответ: JSON с `ok` (boolean) и необязательным `description`. При `ok: true` результат в `result`. При ошибке `ok: false`, `error_code` (целое; «содержимое может измениться») и иногда `parameters` (`ResponseParameters`).
- `ResponseParameters.retry_after`: сколько секунд ждать при превышении лимита (https://core.telegram.org/bots/api#responseparameters).

### getMe
Источник: https://core.telegram.org/bots/api#getme
- Без параметров, проверка токена. Возвращает `BotFullInfo` (поля `id`, `is_bot`, `first_name`, `username` и др.).

### setWebhook / deleteWebhook
Источник: https://core.telegram.org/bots/api#setwebhook, https://core.telegram.org/bots/api#deletewebhook
- `setWebhook`: `url` (HTTPS, обязателен), `allowed_updates` (список типов событий; без него остаётся прошлая настройка), `secret_token` (1–256 символов `A-Z a-z 0-9 _ -`, приходит в заголовке `X-Telegram-Bot-Api-Secret-Token` каждого запроса), необязательные `max_connections` (1–100, по умолчанию 40), `drop_pending_updates`, `ip_address`, `certificate`.
- Telegram шлёт HTTPS POST с JSON `Update`; ответ не 2XX — повторяет «разумное число раз».
- `deleteWebhook`: необязательный `drop_pending_updates`. Возвращает True.
- Порты вебхука: 443, 80, 88, 8443.

### sendMessage
Источник: https://core.telegram.org/bots/api#sendmessage
- `chat_id`, `text` (1–4096 символов после разбора разметки). Без `parse_mode` текст уходит как есть, разметка не применяется.

### Update и Message
Источник: https://core.telegram.org/bots/api#update, https://core.telegram.org/bots/api#message
- `Update.update_id`: целое, растёт по порядку; позволяет отбросить повторы. После недели тишины следующий номер выбирается случайно.
- `Update.message`: новое входящее сообщение.
- `Message`: `chat` (`id`, `type`: `private` для личного чата), `from` (`id`, `is_bot`), `text`, `caption`, `photo` (массив `PhotoSize`, «доступные размеры фото»), `document`, `voice` и другие вложения (`animation`, `sticker`, `video`, `video_note`, `audio`, `contact`, `location`, `venue`, `poll`, `dice`, `story`). У файлов есть `file_id`.
- `chat.id` может быть больше 32 бит (до 52 значащих бит): хранить строкой или 64-битным числом.

### Глубокие ссылки /start
Источник: https://core.telegram.org/bots/features#deep-linking
- `https://t.me/<бот>?start=<параметр>`: в личном чате бот получает сообщение `/start <параметр>`.
- Параметр до 64 символов, `A-Z a-z 0-9 _ -`.

### Решения в коде (TASK-024)
- Клиент Bot API свой (`apps/api/src/modules/platforms/telegram/client.ts`), без grammY: четыре метода, POST JSON, таймаут 10 с.
- `allowed_updates: ["message"]`: другие события боту клиента не нужны.
- `getMe` с 404 считается неверным токеном: коды ошибок в документации не перечислены, 404 на токен несуществующего бота не проверен вживую (проверить в TASK-026). 401 — токен недействителен или отозван.

## 9. Чаты в кабинете и ответ менеджера (TASK-025)

Дописано 2026-12-08. В сессии TASK-025 сайт core.telegram.org не открывался (нет доступа к сети у агента): поля ниже взяты из разделов документации по адресам рядом, их нужно сверить при живой проверке TASK-026.

### sendMessage: предел текста
Источник: https://core.telegram.org/bots/api#sendmessage
- `text`: 1–4096 символов после разбора разметки. Ответ менеджера уходит без `parse_mode`, поэтому предел 4096 относится к тексту как есть (схема `replyTextSchema`, `packages/shared/src/chats.ts`). Длина считается по `String.length` (единицы UTF-16); как считает Telegram эмодзи вне BMP — не описано, проверить в TASK-026 сообщением из 4096 эмодзи.

### User: имя и ник собеседника
Источник: https://core.telegram.org/bots/api#user
- `first_name` (строка), необязательные `last_name`, `username`. В кабинете собеседник: «имя фамилия», иначе `@ник`. Ник сохраняется только вида `^[A-Za-z0-9_]{5,32}$`, имя обрезается до 128 символов (предел наш, в документации предела нет).

### Document: имя файла
Источник: https://core.telegram.org/bots/api#document
- `file_id`, `file_unique_id`, необязательные `file_name`, `mime_type`, `file_size`, `thumbnail`. Имя файла показывается строкой «[файл: имя]».
- Скачивание файла (`getFile`, адрес `https://api.telegram.org/file/bot<токен>/<file_path>`, https://core.telegram.org/bots/api#getfile) в адресе содержит токен: кабинету не отдаётся, скачивание через свой сервер — отдельной задачей.

### Коды ошибок при отправке
Источник: https://core.telegram.org/bots/api#making-requests
- В документации Bot API список кодов `error_code` не приведён, сказано только, что содержимое может меняться. Опираемся на 401 (токен недействителен), 429 (`parameters.retry_after`, https://core.telegram.org/bots/api#responseparameters).
- **403 «посетитель заблокировал бота» в документации Bot API не описан.** Код взят из постановки задачи; в коде 403 у `sendMessage` считается «посетитель заблокировал бота» (ошибка `blocked` у сообщения). Проверить вживую в TASK-026: заблокировать бота в Telegram и ответить из кабинета.

### Решения в коде (TASK-025)
- Ответ уходит через очередь `reply-messages` (pg-boss): при 429 ждём `retry_after` до 60 с, до двух повторов (`sendTextWithRetry`), дольше — ошибка `rate_limited` у сообщения.
- 401 при ответе: бот `disconnected`, у сообщения `bot_disconnected`.
- Отказ с другим кодом и сбой сети: ошибка `failed` без повтора (повтор мог бы отправить сообщение дважды).

## Вопросы без ответа

Ответа в официальной документации нет. Проверять на тестовом канале или спрашивать у @BotSupport. Вопросы 2–5 закрыты живой проверкой 2026-11-26 (раздел «Проверено вживую»), ответы приписаны.

1. Есть ли лимит на количество пригласительных ссылок на один чат и на одного администратора. Не указано. **Открыт.** Вживую: больше 20 ссылок создано без ошибки количества, потолок не найден. ТЗ 2.1 (8.2) задаёт только правило «одна ссылка на одно место размещения»; по нашей оценке это десятки или сотни ссылок на канал.
2. Есть ли лимит частоты вызовов `createChatInviteLink` и других методов управления чатом. Не указано. **Проверено: есть.** В одном замере 20 вызовов подряд, затем 429 с `retry_after` 35.
3. Какое именно право администратора нужно для `createChatInviteLink`, `editChatInviteLink`, `revokeChatInviteLink`. Написано только «соответствующие права». **Проверено для create:** с `can_invite_users` ссылки создаются. Без этого права, а также edit и revoke не проверялись.
4. Приходит ли `chat_member` для каналов и хватает ли любого набора прав администратора. **Проверено: приходит** (бот был с полным набором прав; минимальный набор не проверялся).
5. Приходит ли поле `invite_link` в `chat_member`, когда человек вступил через заявку по нашей ссылке и был одобрен. **Проверено: приходит**, и при ручном принятии, и при `approveChatJoinRequest`.
6. Может ли бот писать пользователю после одобрения заявки, если тот не нажал Start. Не указано. Описано только окно 5 минут до обработки.
7. Сколько сообщений можно отправить в 5-минутном окне и есть ли ограничения на их вид. Не указано.
8. Сколько раз и с какими интервалами Telegram повторяет вебхук, какой таймаут ответа. Сказано только «разумное число попыток».
9. Как работает право `can_send_welcome_messages` и можно ли через него отправлять подарок. Метода в документации нет.
10. Как долго будет работать старый виджет (`/setdomain`, проверка `hash`) после переноса в архив. Сроков отключения нет.
11. Какой допустимый возраст `auth_date` в старом виджете. Не указано.
12. Как узнать источник, если человек вступил в публичный канал по `@username`, через поиск или папку чатов. Поля `invite_link` нет, способа в документации нет.
13. Получает ли бот событие `chat_member`, если человек удалил аккаунт. Не указано.

## Риски для проекта

1. **Неизвестный потолок числа ссылок.** Потолок числа пригласительных ссылок на канал не задокументирован и вживую не найден. По ТЗ 2.1 (8.2) ссылка одна на место размещения; по нашей оценке это десятки или сотни на канал. Личных пригласительных ссылок на посетителя в ТЗ 2.1 нет. При ошибке количества или частоты клиент видит понятное сообщение, создание повторяется из очереди.
2. **Имя ссылки до 32 символов.** UTM-метки целиком не влезут. Хранить соответствие «код ссылки → источник» в своей базе, ключом брать сам `invite_link`.
3. **Подарок в личку возможен только в узком окне.** 5 минут, до одобрения заявки и пока другой администратор не написал человеку. Если очередь обработки вебхуков задержится или сервис упадёт, подарок не уйдёт. Обработка `chat_join_request` должна быть приоритетной, порядок строго «сначала сообщение, потом approve».
4. **Лид-магнит работает только на ссылках с заявкой.** При `creates_join_request=True` нельзя задать `member_limit`. При обычной ссылке (без заявки) события `chat_join_request` нет, и права писать в личку у бота не появляется.
5. **Общий бот = общий лимит.** Около 30 сообщений в секунду на всех клиентов сервиса. Крупный клиент с рекламным всплеском может задержать подарки остальным. Нужна очередь с ограничением скорости, справедливым распределением между клиентами и обработкой 429 по `retry_after`.
6. **chat_member выключен по умолчанию.** Если забыть `"chat_member"` в `allowed_updates`, сервис молча не увидит ни вступлений, ни отписок. Проверять `getWebhookInfo.allowed_updates` при старте.
7. **Потеря событий.** Telegram прекращает повторы вебхука после «разумного числа попыток». При долгом простое часть вступлений пропадёт, а получить историю вступлений задним числом через Bot API нельзя (такого метода в документации нет). Вебхук должен быстро отвечать 2XX и складывать событие в очередь.
8. **Повторная доставка.** Одно событие может прийти дважды. Без уникальности по `update_id` будут двойные подписки в отчёте и двойные подарки.
9. **Права могут отобрать.** Администратор канала может убрать `can_invite_users` или удалить бота. Ссылки и заявки перестанут работать. Следить за `my_chat_member`, показывать клиенту предупреждение в кабинете.
10. **Ссылки привязаны к боту.** Бот управляет только своими ссылками. Ссылки, созданные клиентом вручную, не редактируются, а в событиях приходят в обрезанном виде. При смене бота все ссылки придётся выпускать заново.
11. **Неполная атрибуция.** Вступления по `@username`, через папку, прямую заявку без ссылки приходят без `invite_link`. В отчёте нужна категория «источник неизвестен».
12. **Вход в кабинет: документация переехала на OIDC.** Старый виджет в архиве. Новый проект лучше сразу делать на OpenID Connect, иначе риск переделки. Client Secret и токен бота это секреты: только переменные окружения.
13. **Заголовок COOP.** Если кабинет отдаёт `Cross-Origin-Opener-Policy: same-origin`, вход через JS-библиотеку не работает. Учесть при настройке заголовков безопасности.
14. **Требования к серверу вебхука.** Только IPv4, порты 443/80/88/8443, TLS 1.2+, без редиректов, полная цепочка сертификатов. Учесть при выборе хостинга и прокси.
15. **API быстро меняется.** За ноябрь 2026 добавлены боты-обработчики заявок (`query_id`, `guard_bot`) и приветственные сообщения. Если клиент назначит в канале другого бота обработчиком заявок, поведение наших заявок может измениться, в документации это не описано. Перечитывать changelog перед каждым этапом.
