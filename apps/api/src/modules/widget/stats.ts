import { sql } from 'drizzle-orm';
import { widgetStatsDaily, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';

// Счётчики виджета по сайту и дню (ТЗ 7.10, TASK-022). Таблица widget_stats_daily
// принадлежит этому модулю.

export type WidgetCounter = 'loads' | 'opens' | 'timerShows' | 'exitShows';

// Прибавить единицу к счётчику сайта за сегодня.
// День считается по часовому поясу аккаунта (timezone): так «сегодня» в отчёте совпадает
// с днём клиента, а не с UTC. Часовой пояс уходит параметром запроса.
// Одной командой INSERT ... ON CONFLICT DO UPDATE: при одновременных событиях база
// сама выстраивает их по очереди на строке дня, и сумма выходит точной.
export async function addToWidgetCounter(
  tx: Transaction,
  site: { accountId: string; siteId: string },
  timezone: string,
  counter: WidgetCounter,
): Promise<void> {
  const column = widgetStatsDaily[counter];
  await tx
    .insert(widgetStatsDaily)
    .values({
      accountId: checkedId(site.accountId),
      siteId: checkedId(site.siteId),
      date: sql`(now() at time zone ${timezone})::date`,
      [counter]: 1,
    })
    .onConflictDoUpdate({
      target: [widgetStatsDaily.accountId, widgetStatsDaily.siteId, widgetStatsDaily.date],
      set: { [counter]: sql`${column} + 1` },
    });
}
