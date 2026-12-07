<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { updateSiteRequestSchema, type Site, type WidgetSettings } from '@saas/shared';
import { changeSite, fetchSite, fetchWidgetSettings } from '../api/sites.ts';
import { errorText } from '../api/client.ts';
import InstallInstructions from '../components/InstallInstructions.vue';
import WidgetSettingsForm from '../components/WidgetSettingsForm.vue';
import { embedCode } from '../embed-code.ts';
import { fieldErrors, type FieldErrors } from '../field-errors.ts';
import { formatDateTime } from '../format.ts';

// Страница сайта (ТЗ 6.2, 7.1–7.4; TASK-021): домен и счётчик, код для вставки,
// инструкции, настройки виджета с предпросмотром.

// Номер сайта из адреса страницы (props: true в router.ts). Сервер проверит его сам:
// не UUID или чужой сайт дают 404, страница покажет «Не найдено».
const props = defineProps<{ siteId: string }>();

const site = ref<Site | null>(null);
const scriptUrl = ref('');
const settings = ref<WidgetSettings | null>(null);
const pageError = ref('');

const domain = ref('');
const counter = ref('');
const siteErrors = ref<FieldErrors>({});
const siteStatus = ref('');
const siteError = ref('');

const copyStatus = ref('');

const code = computed(() =>
  site.value === null ? '' : embedCode(scriptUrl.value, site.value.siteKey),
);

function showSite(value: Site) {
  site.value = value;
  domain.value = value.domain;
  counter.value = value.metrikaCounterId ?? '';
}

async function load() {
  try {
    const [detail, widget] = await Promise.all([
      fetchSite(props.siteId),
      fetchWidgetSettings(props.siteId),
    ]);
    scriptUrl.value = detail.widgetScriptUrl;
    showSite(detail.site);
    settings.value = widget;
  } catch (caught) {
    pageError.value = errorText(caught);
  }
}

async function saveSite() {
  siteErrors.value = {};
  siteStatus.value = '';
  siteError.value = '';
  const parsed = updateSiteRequestSchema.safeParse({
    domain: domain.value,
    metrikaCounterId: counter.value,
  });
  if (!parsed.success) {
    siteErrors.value = fieldErrors(parsed.error);
    return;
  }
  try {
    showSite(await changeSite(props.siteId, parsed.data));
    siteStatus.value = 'Сохранено.';
  } catch (caught) {
    siteError.value = errorText(caught);
  }
}

// Буфер обмена бывает недоступен (нет разрешения, страница не по HTTPS): тогда подсказка.
async function copyCode() {
  try {
    await navigator.clipboard.writeText(code.value);
    copyStatus.value = 'Скопировано.';
  } catch {
    copyStatus.value = 'Не удалось скопировать. Выделите код и скопируйте вручную.';
  }
}

onMounted(load);
</script>

<template>
  <p><RouterLink to="/sites">← Все сайты</RouterLink></p>
  <p v-if="pageError !== ''" class="error" role="alert" data-test="page-error">{{ pageError }}</p>
  <template v-if="site !== null">
    <h1 class="site-title">{{ site.domain }}</h1>
    <p>
      Статус:
      <strong>{{ site.installation.status === 'installed' ? 'Установлен' : 'Не найден' }}</strong>
      <template v-if="site.installation.lastSeenAt !== null">
        , последний сигнал {{ formatDateTime(site.installation.lastSeenAt) }}
      </template>
    </p>

    <h2>Сайт</h2>
    <form class="form" novalidate data-test="site-form" @submit.prevent="saveSite">
      <label class="field">
        Домен
        <input v-model="domain" type="text" autocomplete="off" data-test="site-domain" />
      </label>
      <p v-if="siteErrors['domain']" class="error" data-test="domain-error">
        {{ siteErrors['domain'] }}
      </p>
      <label class="field">
        Номер счётчика Яндекс Метрики (можно оставить пустым)
        <input v-model="counter" type="text" inputmode="numeric" data-test="site-counter" />
      </label>
      <p v-if="siteErrors['metrikaCounterId']" class="error" data-test="counter-error">
        {{ siteErrors['metrikaCounterId'] }}
      </p>
      <p v-if="siteError !== ''" class="error" role="alert" data-test="site-error">
        {{ siteError }}
      </p>
      <p v-if="siteStatus !== ''" class="info">{{ siteStatus }}</p>
      <button type="submit" class="button">Сохранить</button>
    </form>

    <h2>Код для вставки</h2>
    <p>Вставьте эту строку на все страницы сайта.</p>
    <textarea
      class="embed-code"
      readonly
      rows="3"
      :value="code"
      aria-label="Код для вставки"
      data-test="embed-code"
    />
    <p class="copy-row">
      <button type="button" class="button" data-test="copy-code" @click="copyCode">
        Скопировать
      </button>
      <span data-test="copy-status">{{ copyStatus }}</span>
    </p>

    <InstallInstructions />

    <h2>Настройки виджета</h2>
    <WidgetSettingsForm v-if="settings !== null" :site-id="siteId" :initial="settings" />
  </template>
</template>

<style scoped>
.site-title {
  overflow-wrap: anywhere;
}

.embed-code {
  width: 100%;
  padding: 8px 10px;
  font-family: ui-monospace, monospace;
  font-size: 14px;
  border: 1px solid #9ca3af;
  border-radius: 6px;
  resize: vertical;
}

.copy-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}
</style>
