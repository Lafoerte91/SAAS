import { db } from './db.ts';
import { generateSiteKey } from './site-key.ts';

export type Site = { id: number; domain: string; siteKey: string };

type SiteRow = { id: number; domain: string; site_key: string };

function toSite(row: SiteRow): Site {
  return { id: row.id, domain: row.domain, siteKey: row.site_key };
}

export async function createSite(userId: number, domain: string): Promise<Site | undefined> {
  const result = await db.query<SiteRow>(
    `insert into sites (user_id, domain, site_key) values ($1, $2, $3)
     on conflict (user_id, domain) do nothing
     returning id, domain, site_key`,
    [userId, domain, generateSiteKey()],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toSite(row);
}

export async function listSites(userId: number): Promise<Site[]> {
  const result = await db.query<SiteRow>(
    'select id, domain, site_key from sites where user_id = $1 order by id',
    [userId],
  );
  return result.rows.map(toSite);
}

export async function findSite(userId: number, siteId: number): Promise<Site | undefined> {
  const result = await db.query<SiteRow>(
    'select id, domain, site_key from sites where user_id = $1 and id = $2',
    [userId, siteId],
  )
  const row = result.rows[0]
  return row === undefined ? undefined : toSite(row)
}

export async function findSiteByKey(
  siteKey: string,
): Promise<{ id: number; domain: string } | undefined> {
  const result = await db.query<{ id: number; domain: string }>(
    'select id, domain from sites where site_key = $1',
    [siteKey],
  );
  return result.rows[0];
}
