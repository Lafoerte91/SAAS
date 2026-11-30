<script setup lang="ts">
import { RouterLink } from 'vue-router';

// Рабочее название: имя сервиса владелец ещё не утвердил.
const serviceName = 'Виджет и аналитика';
</script>

<template>
  <header class="header">
    <RouterLink to="/" class="service-name" data-test="service-name">{{ serviceName }}</RouterLink>
    <!-- Место под переключатель аккаунта (ТЗ 6.1). Появится вместе со входом и сессиями. -->
    <div class="account-switcher" data-test="account-switcher"></div>
  </header>
</template>

<style scoped>
.header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 16px;
  background: #1f2937;
  color: #fff;
}

.service-name {
  color: inherit;
  font-weight: 600;
  text-decoration: none;
}
</style>
