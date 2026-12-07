<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { createSiteRequestSchema, type Site } from '@saas/shared';
import { addSite, fetchSites, removeSite } from '../api/sites.ts';
import { errorText } from '../api/client.ts';
import { fieldErrors } from '../field-errors.ts';
import { formatDateTime } from '../format.ts';

// Страница «Сайты» (ТЗ 6.2, TASK-021): список сайтов аккаунта, добавление, удаление.
// Тексты клиента (домены) выводятся только через {{ }}: Vue вставляет их как текст.

const sites = ref<Site[]>([]);
const loading = ref(true);
const pageError = ref('');

const newDomain = ref('');
const domainError = ref('');
const addError = ref('');
const busy = ref(false);

async function load() {
  try {
    sites.value = await fetchSites();
  } catch (caught) {
    pageError.value = errorText(caught);
  } finally {
    loading.value = false;
  }
}

async function add() {
  domainError.value = '';
  addError.value = '';
  const parsed = createSiteRequestSchema.safeParse({ domain: newDomain.value });
  if (!parsed.success) {
    domainError.value = fieldErrors(parsed.error)['domain'] ?? 'Проверьте домен.';
    return;
  }
  busy.value = true;
  try {
    sites.value = [...sites.value, await addSite(parsed.data)];
    newDomain.value = '';
  } catch (caught) {
    addError.value = errorText(caught);
  } finally {
    busy.value = false;
  }
}

async function remove(site: Site) {
  // confirm: простое подтверждение браузера, отдельное окно для этого не нужно.
  if (!window.confirm(`Удалить сайт ${site.domain} вместе с настройками виджета?`)) {
    return;
  }
  pageError.value = '';
  try {
    await removeSite(site.id);
    sites.value = sites.value.filter((item) => item.id !== site.id);
  } catch (caught) {
    pageError.value = errorText(caught);
  }
}

onMounted(load);
</script>

<template>
  <h1>Сайты</h1>
  <p v-if="pageError !== ''" class="error" role="alert" data-test="page-error">{{ pageError }}</p>
  <p v-if="loading">Загружаем…</p>
  <template v-else>
    <p v-if="sites.length === 0 && pageError === ''">Сайтов пока нет. Добавьте первый.</p>
    <ul class="site-list">
      <li v-for="site in sites" :key="site.id" class="site-row" data-test="site-row">
        <RouterLink :to="{ name: 'site', params: { siteId: site.id } }" class="site-domain">
          {{ site.domain }}
        </RouterLink>
        <span :class="['status', site.installation.status]">
          {{ site.installation.status === 'installed' ? 'Установлен' : 'Не найден' }}
        </span>
        <span v-if="site.installation.lastSeenAt !== null" class="last-seen">
          последний сигнал {{ formatDateTime(site.installation.lastSeenAt) }}
        </span>
        <button type="button" class="link-button" data-test="delete-site" @click="remove(site)">
          Удалить
        </button>
      </li>
    </ul>
  </template>

  <h2>Добавить сайт</h2>
  <form class="form" novalidate data-test="add-site" @submit.prevent="add">
    <label class="field">
      Домен сайта, например site.ru
      <input v-model="newDomain" type="text" autocomplete="off" data-test="new-domain" />
    </label>
    <p v-if="domainError !== ''" class="error" data-test="domain-error">{{ domainError }}</p>
    <p v-if="addError !== ''" class="error" role="alert" data-test="add-error">{{ addError }}</p>
    <button type="submit" class="button" :disabled="busy">Добавить</button>
  </form>
</template>

<style scoped>
.site-list {
  padding: 0;
  list-style: none;
}

.site-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
  padding: 10px 0;
  border-bottom: 1px solid #e5e7eb;
}

.site-domain {
  overflow-wrap: anywhere;
  font-weight: 600;
}

.status.installed {
  color: #15803d;
}

.status.not_found {
  color: #b45309;
}

.last-seen {
  color: #6b7280;
}
</style>
