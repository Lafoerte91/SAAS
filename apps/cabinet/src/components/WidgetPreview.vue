<script setup lang="ts">
import { computed } from 'vue';
import { defaultWidgetSettings, type WidgetSettings } from '@saas/shared';

// Простой статический предпросмотр в стиле «Строгий» (docs/design/widget-mockups.html):
// кнопка в углу и окно выбора мессенджера. Скрипт виджета не загружается: полноценный
// предпросмотр скриптом будет в TASK-023. Тексты клиента только через {{ }} (как текст).
// Мессенджеры в окне для примера: на сайте их список зависит от подключённых ботов (TASK-024).

const props = defineProps<{ settings: WidgetSettings }>();

const colorPattern = /^#[0-9A-Fa-f]{6}$/;

// Пока человек набирает цвет, значение бывает неполным: тогда цвет по умолчанию.
const color = computed(() =>
  colorPattern.test(props.settings.button.color)
    ? props.settings.button.color
    : defaultWidgetSettings.button.color,
);

// Отступ в пределах коробки предпросмотра, даже если в поле пока неверное число.
function offset(value: number): string {
  return `${Number.isInteger(value) ? Math.min(Math.max(value, 0), 200) : 20}px`;
}

const isLeft = computed(() => props.settings.button.corner === 'bottom-left');

const buttonStyle = computed(() => ({
  background: color.value,
  bottom: offset(props.settings.button.offsetY),
  [isLeft.value ? 'left' : 'right']: offset(props.settings.button.offsetX),
}));

const windowStyle = computed(() => ({
  borderTopColor: color.value,
  [isLeft.value ? 'left' : 'right']: offset(props.settings.button.offsetX),
}));
</script>

<template>
  <div
    :class="['preview', isLeft ? 'corner-left' : 'corner-right']"
    data-test="preview"
    aria-label="Предпросмотр виджета"
  >
    <div class="window" :style="windowStyle">
      <p class="title">{{ settings.chooser.title }}</p>
      <p class="text">{{ settings.chooser.text }}</p>
      <div class="messenger">Telegram</div>
      <div class="messenger">MAX</div>
    </div>
    <button
      type="button"
      :class="['fab', settings.button.content === 'text' ? 'fab-text' : 'fab-icon']"
      :style="buttonStyle"
      tabindex="-1"
      data-test="preview-button"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" class="icon">
        <path
          d="M12 4C7.03 4 3 7.36 3 11.5c0 1.97.92 3.76 2.42 5.1-.2 1.3-.85 2.5-1.82 3.4 2 .1 3.88-.55 5.2-1.62.99.27 2.06.42 3.2.42 4.97 0 9-3.36 9-7.5S16.97 4 12 4Z"
          fill="currentColor"
        />
      </svg>
      <span v-if="settings.button.content === 'text'">{{ settings.button.text }}</span>
    </button>
  </div>
</template>

<style scoped>
/* Размеры, рамки и тени из макета «Строгий». */
.preview {
  position: relative;
  height: 440px;
  overflow: hidden;
  background: #f1f5f9;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
}

.window {
  position: absolute;
  bottom: 100px;
  width: min(320px, calc(100% - 24px));
  padding: 16px 18px;
  background: #fff;
  border: 1px solid #e2e8f0;
  border-top: 4px solid;
  border-radius: 12px;
  box-shadow:
    0 2px 4px rgba(15, 23, 42, 0.06),
    0 12px 32px rgba(15, 23, 42, 0.14);
}

.title {
  margin: 0 0 6px;
  font-size: 17px;
  font-weight: 650;
  overflow-wrap: anywhere;
}

.text {
  margin: 0 0 12px;
  font-size: 15px;
  color: #334155;
  overflow-wrap: anywhere;
}

.messenger {
  margin-top: 8px;
  padding: 12px 14px;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  font-weight: 600;
}

.fab {
  position: absolute;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: calc(100% - 24px);
  color: #fff;
  border: 0;
  box-shadow:
    0 2px 4px rgba(15, 23, 42, 0.1),
    0 6px 16px rgba(15, 23, 42, 0.16);
  font:
    600 15px/1 system-ui,
    sans-serif;
}

.fab-icon {
  justify-content: center;
  width: 56px;
  height: 56px;
  border-radius: 16px;
}

.fab-text {
  height: 52px;
  padding: 0 22px 0 18px;
  border-radius: 12px;
  overflow: hidden;
  white-space: nowrap;
}

.icon {
  width: 26px;
  height: 26px;
  flex: none;
}
</style>
