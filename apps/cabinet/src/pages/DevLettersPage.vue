<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { devLettersResponseSchema, type DevLettersResponse } from '@saas/shared';
import { ApiError, apiRequest, errorText } from '../api/client.ts';

// Страница разработки: последние письма из заглушки сервера (пока письма не уходят на почту).
// Есть только в режиме разработки Vite (router.ts, main.ts). Сервер отдаёт письма только
// при DEV_LETTERS=true. Ссылку из письма скопируйте в адресную строку.

const letters = ref<DevLettersResponse['letters']>([]);
const error = ref('');
const loading = ref(false);

async function load() {
  error.value = '';
  loading.value = true;
  try {
    letters.value = (await apiRequest('/api/dev/letters', devLettersResponseSchema)).letters;
  } catch (caught) {
    error.value =
      caught instanceof ApiError && caught.status === 404
        ? 'Маршрут писем на сервере выключен: задайте DEV_LETTERS=true в .env и перезапустите сервер.'
        : errorText(caught);
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>

<template>
  <h1>Последние письма</h1>
  <p>
    <button type="button" class="button" :disabled="loading" @click="load">Обновить</button>
  </p>
  <p v-if="error !== ''" class="error" role="alert" data-test="error">{{ error }}</p>
  <p v-else-if="letters.length === 0 && !loading">Писем нет.</p>
  <article v-for="(letter, index) in letters" :key="index" class="letter">
    <p><strong>Кому:</strong> {{ letter.to }}</p>
    <p><strong>Тема:</strong> {{ letter.subject }}</p>
    <pre class="letter-text">{{ letter.text }}</pre>
  </article>
</template>

<style scoped>
.letter {
  margin-bottom: 16px;
  padding: 12px;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  background: #fff;
}

.letter p {
  margin: 0 0 4px;
}

.letter-text {
  margin: 8px 0 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-family: inherit;
}
</style>
