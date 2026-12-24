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
