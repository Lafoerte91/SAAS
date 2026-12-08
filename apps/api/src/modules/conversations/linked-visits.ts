import { eq, type SQLWrapper } from 'drizzle-orm';
import { conversationVisits, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';

// Визиты, привязанные к чатам аккаунта (TASK-027): подзапрос для очистки визитов.
// Таблица conversation_visits принадлежит этому модулю, поэтому модуль визитов (widget)
// получает подзапрос отсюда, а не читает таблицу сам. Привязанный визит это источник чата,
// он хранится всегда.
// Почему отдельный файл: он ничего не импортирует из модуля widget, а widget/visits.ts
// импортирует его. Так между файлами модулей нет круга импортов.
export function linkedVisitIds(tx: Transaction, accountId: string): SQLWrapper {
  return tx
    .select({ visitId: conversationVisits.visitId })
    .from(conversationVisits)
    .where(eq(conversationVisits.accountId, checkedId(accountId)));
}
