<script setup lang="ts">
import { ref, toRaw } from 'vue';
import { widgetSettingsLimits, widgetSettingsSchema, type WidgetSettings } from '@saas/shared';
import { saveWidgetSettings } from '../api/sites.ts';
import { errorText } from '../api/client.ts';
import { fieldErrors, type FieldErrors } from '../field-errors.ts';
import WidgetPreview from './WidgetPreview.vue';

// Форма настроек виджета (ТЗ 7.1–7.3). Проверка общей схемой widgetSettingsSchema
// до отправки: ошибки показываются у полей. Сервер проверяет ту же схему ещё раз.
// У полей data-test="setting-<путь>" и ошибка data-test="error-<путь>": путь как в схеме.

const props = defineProps<{ siteId: string; initial: WidgetSettings }>();

// Своя копия: форма меняет её, исходные настройки страницы не трогаются до сохранения.
// toRaw: structuredClone не умеет копировать реактивную обёртку Vue, только сам объект.
const settings = ref<WidgetSettings>(structuredClone(toRaw(props.initial)));
const errors = ref<FieldErrors>({});
const status = ref('');
const error = ref('');
const busy = ref(false);

const { offsetPx, timerMinutes } = widgetSettingsLimits;

async function save() {
  errors.value = {};
  status.value = '';
  error.value = '';
  const parsed = widgetSettingsSchema.safeParse(settings.value);
  if (!parsed.success) {
    errors.value = fieldErrors(parsed.error);
    error.value = 'Исправьте поля с ошибками.';
    return;
  }
  busy.value = true;
  try {
    settings.value = await saveWidgetSettings(props.siteId, parsed.data);
    status.value = 'Сохранено.';
  } catch (caught) {
    error.value = errorText(caught);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="settings-layout">
    <form class="form wide" novalidate data-test="widget-form" @submit.prevent="save">
      <fieldset>
        <legend>Кнопка</legend>
        <label class="field">
          Стиль
          <select v-model="settings.style" data-test="setting-style">
            <option value="strict">Строгий</option>
          </select>
        </label>
        <label class="field">
          Угол
          <select v-model="settings.button.corner" data-test="setting-button.corner">
            <option value="bottom-right">Справа внизу</option>
            <option value="bottom-left">Слева внизу</option>
          </select>
        </label>
        <label class="field">
          Отступ сбоку, пикселей ({{ offsetPx.min }}–{{ offsetPx.max }})
          <input
            v-model.number="settings.button.offsetX"
            type="number"
            data-test="setting-button.offsetX"
          />
        </label>
        <p v-if="errors['button.offsetX']" class="error" data-test="error-button.offsetX">
          {{ errors['button.offsetX'] }}
        </p>
        <label class="field">
          Отступ снизу, пикселей ({{ offsetPx.min }}–{{ offsetPx.max }})
          <input
            v-model.number="settings.button.offsetY"
            type="number"
            data-test="setting-button.offsetY"
          />
        </label>
        <p v-if="errors['button.offsetY']" class="error" data-test="error-button.offsetY">
          {{ errors['button.offsetY'] }}
        </p>
        <label class="field">
          Цвет, например #2563EB
          <input v-model="settings.button.color" type="text" data-test="setting-button.color" />
        </label>
        <p v-if="errors['button.color']" class="error" data-test="error-button.color">
          {{ errors['button.color'] }}
        </p>
        <label class="field">
          На кнопке
          <select v-model="settings.button.content" data-test="setting-button.content">
            <option value="icon">Значок</option>
            <option value="text">Значок и текст</option>
          </select>
        </label>
        <label class="field">
          Текст на кнопке
          <input v-model="settings.button.text" type="text" data-test="setting-button.text" />
        </label>
        <p v-if="errors['button.text']" class="error" data-test="error-button.text">
          {{ errors['button.text'] }}
        </p>
        <label class="check">
          <input
            v-model="settings.button.showOnDesktop"
            type="checkbox"
            data-test="setting-button.showOnDesktop"
          />
          Показывать на компьютерах
        </label>
        <label class="check">
          <input
            v-model="settings.button.showOnMobile"
            type="checkbox"
            data-test="setting-button.showOnMobile"
          />
          Показывать на телефонах
        </label>
      </fieldset>

      <fieldset>
        <legend>Окно выбора мессенджера</legend>
        <label class="field">
          Заголовок
          <input v-model="settings.chooser.title" type="text" data-test="setting-chooser.title" />
        </label>
        <p v-if="errors['chooser.title']" class="error" data-test="error-chooser.title">
          {{ errors['chooser.title'] }}
        </p>
        <label class="field">
          Текст
          <textarea v-model="settings.chooser.text" rows="3" data-test="setting-chooser.text" />
        </label>
        <p v-if="errors['chooser.text']" class="error" data-test="error-chooser.text">
          {{ errors['chooser.text'] }}
        </p>
      </fieldset>

      <fieldset>
        <legend>Окно по таймеру</legend>
        <label class="check">
          <input
            v-model="settings.timerPopup.enabled"
            type="checkbox"
            data-test="setting-timerPopup.enabled"
          />
          Включено
        </label>
        <label class="field">
          Через сколько минут от начала визита ({{ timerMinutes.min }}–{{ timerMinutes.max }})
          <input
            v-model.number="settings.timerPopup.minutes"
            type="number"
            data-test="setting-timerPopup.minutes"
          />
        </label>
        <p v-if="errors['timerPopup.minutes']" class="error" data-test="error-timerPopup.minutes">
          {{ errors['timerPopup.minutes'] }}
        </p>
        <label class="field">
          Заголовок
          <input
            v-model="settings.timerPopup.title"
            type="text"
            data-test="setting-timerPopup.title"
          />
        </label>
        <p v-if="errors['timerPopup.title']" class="error" data-test="error-timerPopup.title">
          {{ errors['timerPopup.title'] }}
        </p>
        <label class="field">
          Текст
          <textarea
            v-model="settings.timerPopup.text"
            rows="3"
            data-test="setting-timerPopup.text"
          />
        </label>
        <p v-if="errors['timerPopup.text']" class="error" data-test="error-timerPopup.text">
          {{ errors['timerPopup.text'] }}
        </p>
      </fieldset>

      <fieldset>
        <legend>Окно при уходе с сайта</legend>
        <label class="check">
          <input
            v-model="settings.exitPopup.enabled"
            type="checkbox"
            data-test="setting-exitPopup.enabled"
          />
          Включено
        </label>
        <label class="field">
          Заголовок
          <input
            v-model="settings.exitPopup.title"
            type="text"
            data-test="setting-exitPopup.title"
          />
        </label>
        <p v-if="errors['exitPopup.title']" class="error" data-test="error-exitPopup.title">
          {{ errors['exitPopup.title'] }}
        </p>
        <label class="field">
          Текст (например, скидка за сообщение)
          <textarea v-model="settings.exitPopup.text" rows="3" data-test="setting-exitPopup.text" />
        </label>
        <p v-if="errors['exitPopup.text']" class="error" data-test="error-exitPopup.text">
          {{ errors['exitPopup.text'] }}
        </p>
        <label class="check">
          <input
            v-model="settings.exitPopup.mobileFastScrollUp"
            type="checkbox"
            data-test="setting-exitPopup.mobileFastScrollUp"
          />
          На телефоне показывать при быстрой прокрутке вверх
        </label>
      </fieldset>

      <p v-if="error !== ''" class="error" role="alert" data-test="widget-error">{{ error }}</p>
      <p v-if="status !== ''" class="info" data-test="widget-status">{{ status }}</p>
      <button type="submit" class="button" :disabled="busy">Сохранить настройки</button>
    </form>
    <WidgetPreview :settings="settings" />
  </div>
</template>

<style scoped>
.settings-layout {
  display: grid;
  gap: 24px;
  align-items: start;
}

/* На широком экране предпросмотр справа от формы и остаётся на виду при прокрутке. */
@media (min-width: 800px) {
  .settings-layout {
    grid-template-columns: minmax(0, 1fr) 360px;
  }

  .settings-layout > :last-child {
    position: sticky;
    top: 16px;
  }
}

fieldset {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 0;
  padding: 12px 16px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
}

legend {
  font-weight: 600;
}
</style>
