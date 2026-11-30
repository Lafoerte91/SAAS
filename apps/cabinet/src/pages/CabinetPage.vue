<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { healthResponseSchema } from '@saas/shared';
import { apiRequest } from '../api/client.ts';

// Состояние сервера: ещё проверяем, доступен, недоступен.
type ServerState = 'checking' | 'available' | 'unavailable';

const serverState = ref<ServerState>('checking');

const stateTexts: Record<ServerState, string> = {
  checking: 'Проверяем сервер…',
  available: 'Сервер доступен',
  unavailable: 'Сервер недоступен',
};

async function checkServer() {
  try {
    await apiRequest('/health', healthResponseSchema);
    serverState.value = 'available';
  } catch {
    // Любая ошибка (нет связи, ошибка сервера, неверный ответ) для человека значит одно.
    serverState.value = 'unavailable';
  }
}

onMounted(checkServer);
</script>

<template>
  <h1>Кабинет</h1>
  <p class="server-state" :class="serverState">{{ stateTexts[serverState] }}</p>
</template>

<style scoped>
.server-state.available {
  color: #15803d;
}

.server-state.unavailable {
  color: #b91c1c;
}
</style>
