import {
  siteDetailResponseSchema,
  siteListResponseSchema,
  siteResponseSchema,
  widgetSettingsResponseSchema,
  type createSiteRequestSchema,
  type Site,
  type SiteDetailResponse,
  type updateSiteRequestSchema,
  type WidgetSettings,
} from '@saas/shared';
import type { z } from 'zod';
import { apiPath, apiRequest, apiRequestWithoutBody } from './client.ts';

// Запросы сайтов и настроек виджета (маршруты TASK-021: apps/api/src/modules/sites/routes.ts,
// apps/api/src/modules/widget/routes.ts). Тела запросов уже проверены общими схемами.

type CreateSiteBody = z.output<typeof createSiteRequestSchema>;
type UpdateSiteBody = z.output<typeof updateSiteRequestSchema>;

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export async function fetchSites(): Promise<Site[]> {
  return (await apiRequest('/api/sites', siteListResponseSchema)).sites;
}

export async function addSite(body: CreateSiteBody): Promise<Site> {
  return (await apiRequest('/api/sites', siteResponseSchema, jsonInit('POST', body))).site;
}

export function fetchSite(siteId: string): Promise<SiteDetailResponse> {
  return apiRequest(apiPath`/api/sites/${siteId}`, siteDetailResponseSchema);
}

export async function changeSite(siteId: string, body: UpdateSiteBody): Promise<Site> {
  const path = apiPath`/api/sites/${siteId}`;
  return (await apiRequest(path, siteResponseSchema, jsonInit('PUT', body))).site;
}

export function removeSite(siteId: string): Promise<void> {
  return apiRequestWithoutBody(apiPath`/api/sites/${siteId}`, { method: 'DELETE' });
}

export async function fetchWidgetSettings(siteId: string): Promise<WidgetSettings> {
  const path = apiPath`/api/sites/${siteId}/widget-settings`;
  return (await apiRequest(path, widgetSettingsResponseSchema)).settings;
}

export async function saveWidgetSettings(
  siteId: string,
  settings: WidgetSettings,
): Promise<WidgetSettings> {
  const path = apiPath`/api/sites/${siteId}/widget-settings`;
  const init = jsonInit('PUT', { settings });
  return (await apiRequest(path, widgetSettingsResponseSchema, init)).settings;
}
