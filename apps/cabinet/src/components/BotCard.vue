<script setup lang="ts">
import { ref, watch } from 'vue';
import { botWelcomeLimits, welcomeTextSchema, type ClientBot, type Site } from '@saas/shared';
import { deleteBot, disconnectBot, saveBotSites, saveWelcomeText } from '../api/bots.ts';
import { errorText } from '../api/client.ts';

// Один бот на странице «Боты» (TASK-024): статус, сайты, приветствие, отключение, удаление.
// Изменения отдаёт странице событиями: changed (новая запись бота), deleted (номер бота)
// и sitesSaved (сайты сохранены: у других ботов привязки могли смениться, TASK-025).

const props = defineProps<{ bot: ClientBot; sites: Site[] }>();
const emit = defineEmits<{
  changed: [bot: ClientBot];
  deleted: [botId: string];
  sitesSaved: [];
}>();

const welcome = ref(props.bot.welcomeText);
const welcomeError = ref('');
const welcomeSaved = ref(false);
const checkedSites = ref<string[]>([...props.bot.siteIds]);
const sitesSaved = ref(false);
const error = ref('');

// Запись бота пришла с сервера заново: показать то, что сохранено там.
watch(
  () => props.bot,
  (bot) => {
    welcome.value = bot.welcomeText;
    checkedSites.value = [...bot.siteIds];
  },
);

async function run(work: () => Promise<void>) {
  error.value = '';
  try {
    await work();
  } catch (caught) {
    error.value = errorText(caught);
  }
}

function saveWelcome() {
  welcomeSaved.value = false;
  welcomeError.value = '';
  const parsed = welcomeTextSchema.safeParse(welcome.value);
  if (!parsed.success) {
    welcomeError.value = parsed.error.issues[0]?.message ?? 'Проверьте приветствие.';
    return;
  }
  return run(async () => {
    emit('changed', await saveWelcomeText(props.bot.id, parsed.data));
    welcomeSaved.value = true;
  });
}

function saveSites() {
  sitesSaved.value = false;
  // Порядок как в списке сайтов на странице.
  const siteIds = props.sites
    .map((site) => site.id)
    .filter((id) => checkedSites.value.includes(id));
  return run(async () => {
    emit('changed', await saveBotSites(props.bot.id, siteIds));
    sitesSaved.value = true;
    emit('sitesSaved');
  });
}

function disconnect() {
  const question = `Отключить бота @${props.bot.username}? Посетители не смогут писать через него.`;
  if (!window.confirm(question)) {
    return;
  }
  return run(async () => {
    emit('changed', await disconnectBot(props.bot.id));
  });
}

function remove() {
  // Вместе с ботом сервер сразу стирает данные его посетителей (TASK-033): чаты, сообщения
  // (и служебные записи входящих), визиты его чатов. Об этом спрашиваем прямо.
  const question =
    `Удалить бота @${props.bot.username}? Сразу и без возврата удалятся его чаты, ` +
    'все сообщения посетителей, визиты, с которых начинались чаты, и привязки к сайтам.';
  if (!window.confirm(question)) {
    return;
  }
  return run(async () => {
    await deleteBot(props.bot.id);
    emit('deleted', props.bot.id);
  });
}
</script>

<template>
  <section class="bot" data-test="bot-row">
    <h2 class="bot-name">
      @{{ bot.username }}
      <span :class="['status', bot.status]">
        {{ bot.status === 'active' ? 'Подключён' : 'Отключён' }}
      </span>
    </h2>
    <p v-if="error !== ''" class="error" role="alert" data-test="bot-error">{{ error }}</p>

    <fieldset class="sites">
      <legend>Сайты, где кнопка Telegram ведёт к этому боту</legend>
      <p v-if="sites.length === 0">Сайтов пока нет. Добавьте сайт на странице «Сайты».</p>
      <label v-for="site in sites" :key="site.id" class="site">
        <input v-model="checkedSites" type="checkbox" :value="site.id" data-test="bot-site" />
        {{ site.domain }}
      </label>
      <p class="hint">У сайта один бот Telegram: отметка здесь снимает сайт с другого бота.</p>
      <button type="button" class="button" data-test="save-sites" @click="saveSites">
        Сохранить сайты
      </button>
      <span v-if="sitesSaved" class="saved" data-test="sites-saved">Сохранено</span>
    </fieldset>

    <label class="field">
      Приветствие после перехода с сайта
      <textarea
        v-model="welcome"
        rows="3"
        :maxlength="botWelcomeLimits.max"
        data-test="welcome-text"
      ></textarea>
    </label>
    <p v-if="welcomeError !== ''" class="error" data-test="welcome-error">{{ welcomeError }}</p>
    <button type="button" class="button" data-test="save-welcome" @click="saveWelcome">
      Сохранить приветствие
    </button>
    <span v-if="welcomeSaved" class="saved" data-test="welcome-saved">Сохранено</span>

    <div class="actions">
      <button
        v-if="bot.status === 'active'"
        type="button"
        class="link-button"
        data-test="disconnect-bot"
        @click="disconnect"
      >
        Отключить
      </button>
      <button type="button" class="link-button" data-test="delete-bot" @click="remove">
        Удалить
      </button>
    </div>
  </section>
</template>

<style scoped>
.bot {
  max-width: 640px;
  padding: 12px 0;
  border-bottom: 1px solid #e5e7eb;
}

.bot-name {
  overflow-wrap: anywhere;
}

.status {
  margin-left: 8px;
  font-size: 1rem;
  font-weight: normal;
}

.status.active {
  color: #15803d;
}

.status.disconnected {
  color: #b45309;
}

.sites {
  margin: 12px 0;
  border: 1px solid #e5e7eb;
}

.site {
  display: block;
  overflow-wrap: anywhere;
}

.hint {
  color: #6b7280;
}

.saved {
  margin-left: 8px;
  color: #15803d;
}

.actions {
  display: flex;
  gap: 16px;
  margin-top: 12px;
}
</style>
