<script setup lang="ts">
import { RouterView } from 'vue-router';
import AppHeader from './components/AppHeader.vue';
import { session } from './session.ts';
</script>

<template>
  <AppHeader />
  <main class="content">
    <!-- Ключ меняется при переключении аккаунта: страница создаётся заново
         и не показывает данные прежнего аккаунта. -->
    <RouterView :key="session.accountVersion" />
  </main>
</template>

<style scoped>
.content {
  max-width: 960px;
  margin: 0 auto;
  padding: 24px 16px;
}
</style>
