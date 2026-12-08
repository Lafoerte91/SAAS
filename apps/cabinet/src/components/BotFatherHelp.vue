<script setup lang="ts">
// Как создать бота в Telegram. По официальной справке:
// https://core.telegram.org/bots/features#botfather (конспект: docs/research/telegram-bot-api.md, раздел 8).
// Ссылки на t.me нет: страницы кабинета не ссылаются на сторонние адреса (test/page-security.test.ts).
</script>

<template>
  <ol class="help" data-test="botfather-help">
    <li>Найдите в Telegram бота <b>@BotFather</b> и отправьте ему команду <code>/newbot</code>.</li>
    <li>Введите название бота: его увидят посетители в чате.</li>
    <li>
      Введите имя бота для ссылки: от 5 до 32 символов, латиница, цифры и <code>_</code>, в конце
      обязательно <code>bot</code>, например <code>shop_bot</code> или <code>ShopBot</code>.
    </li>
    <li>
      BotFather пришлёт токен вида <code>110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw</code>.
      Скопируйте его целиком и вставьте в поле ниже. Токен даёт полное управление ботом: никому его
      не пересылайте.
    </li>
    <li>
      Токен потерялся или попал к чужим людям: отправьте BotFather команду <code>/token</code>,
      выберите бота и получите новый токен. Здесь нажмите «Отключить» у этого бота и подключите его
      заново с новым токеном.
    </li>
  </ol>
</template>

<style scoped>
.help {
  max-width: 640px;
  padding-left: 20px;
  line-height: 1.5;
}

.help code {
  overflow-wrap: anywhere;
}
</style>
