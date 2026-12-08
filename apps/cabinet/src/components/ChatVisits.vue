<script setup lang="ts">
import type { ChatVisit } from '@saas/shared';
import { safeHttpUrl } from '../chat-format.ts';
import { formatDateTime } from '../format.ts';

// Блок «Откуда пришёл» (ТЗ 7.5, TASK-025): все визиты чата, новые первыми.
// Адреса и метки как прислал посетитель: выводятся через {{ }}. Адрес становится ссылкой
// только после проверки http(s) (safeHttpUrl), ссылка открывается в новой вкладке
// без передачи адреса кабинета (rel="noopener noreferrer").

defineProps<{ visits: ChatVisit[] }>();

type Row = { label: string; value: string | null; isUrl: boolean };

function rowsOf(visit: ChatVisit): Row[] {
  const text = (label: string, value: string | null): Row => ({ label, value, isUrl: false });
  const url = (label: string, value: string | null): Row => ({ label, value, isUrl: true });
  return [
    text('Время визита', formatDateTime(visit.createdAt)),
    text('Сайт', visit.siteDomain),
    url('Первая страница', visit.landingUrl),
    url('Страница перехода', visit.pageUrl),
    url('Откуда пришёл', visit.referrer),
    text('utm_source', visit.utmSource),
    text('utm_medium', visit.utmMedium),
    text('utm_campaign', visit.utmCampaign),
    text('utm_content', visit.utmContent),
    text('utm_term', visit.utmTerm),
    text('yclid', visit.yclid),
    text('ClientID Метрики', visit.clientId),
  ].filter((row) => row.value !== null);
}

function linkOf(value: string | null): string | null {
  return safeHttpUrl(value)?.href ?? null;
}
</script>

<template>
  <section class="visits">
    <h2>Откуда пришёл</h2>
    <p v-if="visits.length === 0" data-test="no-source">
      Без источника: посетитель нашёл бота сам, не через виджет на сайте.
    </p>
    <dl v-for="visit in visits" :key="visit.id" class="visit" data-test="visit">
      <template v-for="row in rowsOf(visit)" :key="row.label">
        <dt>{{ row.label }}</dt>
        <dd>
          <a
            v-if="row.isUrl && linkOf(row.value) !== null"
            :href="linkOf(row.value) ?? undefined"
            target="_blank"
            rel="noopener noreferrer"
            >{{ row.value }}</a
          >
          <template v-else>{{ row.value }}</template>
        </dd>
      </template>
    </dl>
  </section>
</template>

<style scoped>
.visit {
  display: grid;
  grid-template-columns: minmax(0, max-content) minmax(0, 1fr);
  gap: 2px 12px;
  margin: 0 0 12px;
  padding: 8px 0;
  border-bottom: 1px solid #e5e7eb;
  overflow-wrap: anywhere;
}

.visit dt {
  color: #6b7280;
}

.visit dd {
  margin: 0;
  min-width: 0;
}
</style>
