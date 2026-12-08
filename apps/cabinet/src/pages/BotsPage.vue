<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { botTokenSchema, type ClientBot, type Site } from '@saas/shared';
import { connectBot, fetchBots } from '../api/bots.ts';
import { fetchSites } from '../api/sites.ts';
import { errorText } from '../api/client.ts';
import BotCard from '../components/BotCard.vue';
import BotFatherHelp from '../components/BotFatherHelp.vue';

// Страница «Боты» (ТЗ 7.6, TASK-024): подключение бота Telegram по токену, список ботов.
// Токен после отправки стирается из поля и больше нигде не показывается: сервер его
// не возвращает. Имена ботов и домены выводятся только через {{ }} (Vue вставляет текст).

const bots = ref<ClientBot[]>([]);
const sites = ref<Site[]>([]);
const enabled = ref(true);
const loading = ref(true);
const pageError = ref('');

const token = ref('');
const tokenError = ref('');
const connectError = ref('');
const busy = ref(false);

// Сайты по алфавиту: так галочки у всех ботов стоят в одном порядке.
const sortedSites = computed(() =>
  [...sites.value].sort((a, b) => a.domain.localeCompare(b.domain)),
);

async function load() {
  try {
    const [list, siteList] = await Promise.all([fetchBots(), fetchSites()]);
    bots.value = list.bots;
    enabled.value = list.enabled;
    sites.value = siteList;
  } catch (caught) {
    pageError.value = errorText(caught);
  } finally {
    loading.value = false;
  }
}

async function connect() {
  tokenError.value = '';
  connectError.value = '';
  const parsed = botTokenSchema.safeParse(token.value);
  if (!parsed.success) {
    tokenError.value = parsed.error.issues[0]?.message ?? 'Проверьте токен.';
    return;
  }
  busy.value = true;
  try {
    const bot = await connectBot(parsed.data);
    // Повторное подключение отключённого бота возвращает ту же запись: заменить её.
    bots.value = [...bots.value.filter((item) => item.id !== bot.id), bot];
    token.value = '';
  } catch (caught) {
    connectError.value = errorText(caught);
  } finally {
    busy.value = false;
  }
}

function replaceBot(bot: ClientBot) {
  bots.value = bots.value.map((item) => (item.id === bot.id ? bot : item));
}

function forgetBot(botId: string) {
  bots.value = bots.value.filter((item) => item.id !== botId);
}

// Сайт, отмеченный у одного бота, сервер снимает с другого бота того же мессенджера
// (у сайта один бот Telegram). Поэтому после сохранения сайтов список берётся заново:
// у других ботов не остаются устаревшие галочки (замечание reviewer TASK-024).
const reloadError = ref('');

async function reloadBots() {
  reloadError.value = '';
  try {
    bots.value = (await fetchBots()).bots;
  } catch (caught) {
    reloadError.value = errorText(caught);
  }
}

onMounted(load);
</script>

<template>
  <h1>Боты</h1>
  <p v-if="pageError !== ''" class="error" role="alert" data-test="page-error">{{ pageError }}</p>
  <p v-if="loading">Загружаем…</p>
  <template v-else-if="pageError === ''">
    <p v-if="!enabled" class="error" data-test="bots-disabled">
      Подключение ботов сейчас выключено на сервере. Напишите в поддержку сервиса.
    </p>
    <p v-if="bots.length === 0">Ботов пока нет. Подключите первого по инструкции ниже.</p>
    <p v-if="reloadError !== ''" class="error" role="alert" data-test="reload-error">
      {{ reloadError }}
    </p>
    <BotCard
      v-for="bot in bots"
      :key="bot.id"
      :bot="bot"
      :sites="sortedSites"
      @changed="replaceBot"
      @deleted="forgetBot"
      @sites-saved="reloadBots"
    />

    <h2>Подключить бота Telegram</h2>
    <BotFatherHelp />
    <form v-if="enabled" class="form" novalidate data-test="connect-bot" @submit.prevent="connect">
      <label class="field">
        Токен бота из @BotFather
        <!-- password: токен не виден на экране; autocomplete off: браузер не подставляет
             и не предлагает сохранить сохранённые пароли в это поле. -->
        <input
          v-model="token"
          type="password"
          autocomplete="off"
          spellcheck="false"
          data-test="bot-token"
        />
      </label>
      <p v-if="tokenError !== ''" class="error" data-test="token-error">{{ tokenError }}</p>
      <p v-if="connectError !== ''" class="error" role="alert" data-test="connect-error">
        {{ connectError }}
      </p>
      <button type="submit" class="button" :disabled="busy">Подключить</button>
    </form>
  </template>
</template>
