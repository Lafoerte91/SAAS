import { PGlite } from '@electric-sql/pglite';

export const db = new PGlite();

await db.exec(`
  create table if not exists users (
    id integer generated always as identity primary key,
    email text not null unique,
    password_hash text not null,
    created_at timestamptz not null default now()
  )
`);

// Сайты клиента (шаг 8). В настоящем сервисе владелец сайта это аккаунт (account_id),
// здесь для простоты пользователь (user_id). Смысл тот же: у каждой строки есть хозяин.
await db.exec(`
  create table if not exists sites (
    id integer generated always as identity primary key,
    user_id integer not null references users(id) on delete cascade,
    domain text not null,
    site_key text not null unique,
    created_at timestamptz not null default now(),
    unique (user_id, domain)
  )
`);

// Визиты (шаг 9): посетитель сайта нажал кнопку мессенджера. Код визита уходит в ссылку на бота,
// по нему бот узнает, с какого сайта и из какой рекламы пришёл человек. Код живёт 7 дней.
await db.exec(`
  create table if not exists visits (
    id integer generated always as identity primary key,
    site_id integer not null references sites(id) on delete cascade,
    code text not null,
    platform text not null check (platform in ('telegram', 'max')),
    utm_source text,
    page_url text,
    expires_at timestamptz not null default now() + interval '7 days',
    created_at timestamptz not null default now(),
    unique (site_id, code)
  )
`);
