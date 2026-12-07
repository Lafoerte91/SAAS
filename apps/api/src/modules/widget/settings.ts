import { and, eq, sql } from 'drizzle-orm';
import { defaultWidgetSettings, widgetSettingsSchema, type WidgetSettings } from '@saas/shared';
import { widgetSettings, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';

// Настройки виджета сайта (ТЗ 7.1–7.3, TASK-021). Таблица widget_settings принадлежит этому
// модулю: модуль sites создаёт строку только через insertDefaultWidgetSettings.
// Все функции получают account_id из сессии и ограничивают им выборку (ТЗ 11),
// поверх этого строки другого аккаунта отсекает RLS.

// Настройки в базе не прошли общую схему. Почему отдельная ошибка, а не ZodError:
// ZodError общий обработчик считает ошибкой запроса (400), а здесь сбой на сервере (500).
export class StoredSettingsError extends Error {
  override name = 'StoredSettingsError';
  constructor() {
    super('настройки виджета в базе не прошли проверку схемой');
  }
}

// Строка настроек по умолчанию для нового сайта. Вызывать в той же транзакции,
// где создаётся сайт: сайт и его настройки появляются вместе или не появляются вовсе.
export async function insertDefaultWidgetSettings(
  tx: Transaction,
  accountId: string,
  siteId: string,
): Promise<void> {
  await tx.insert(widgetSettings).values({
    accountId: checkedId(accountId),
    siteId: checkedId(siteId),
    settings: defaultWidgetSettings,
  });
}

// Настройки сайта или undefined, если сайта нет в этом аккаунте.
export async function readWidgetSettings(
  tx: Transaction,
  accountId: string,
  siteId: string,
): Promise<WidgetSettings | undefined> {
  const [row] = await tx
    .select({ settings: widgetSettings.settings })
    .from(widgetSettings)
    .where(ownRow(accountId, siteId));
  return row === undefined ? undefined : checkedSettings(row.settings);
}

// Сохранить настройки (уже проверенные схемой). undefined: сайта нет в этом аккаунте.
export async function saveWidgetSettings(
  tx: Transaction,
  accountId: string,
  siteId: string,
  settings: WidgetSettings,
): Promise<WidgetSettings | undefined> {
  const [row] = await tx
    .update(widgetSettings)
    .set({ settings, updatedAt: sql`now()` })
    .where(ownRow(accountId, siteId))
    .returning({ settings: widgetSettings.settings });
  return row === undefined ? undefined : checkedSettings(row.settings);
}

function ownRow(accountId: string, siteId: string) {
  return and(
    eq(widgetSettings.accountId, checkedId(accountId)),
    eq(widgetSettings.siteId, checkedId(siteId)),
  );
}

// Из базы приходит unknown (jsonb): наружу только то, что прошло общую схему.
function checkedSettings(stored: unknown): WidgetSettings {
  const parsed = widgetSettingsSchema.safeParse(stored);
  if (!parsed.success) {
    throw new StoredSettingsError();
  }
  return parsed.data;
}
