-- CRM users and their password hashes. Keep in sync with postgresStore() in
-- server/store.ts, which applies the same idempotent statements on first connection.
-- Profiles are created with scripts/set-user.ts (see README), never from code or env vars.

CREATE TABLE IF NOT EXISTS public.besto_users (
  id TEXT PRIMARY KEY CHECK (id <> '' AND id = lower(id)),
  name TEXT NOT NULL CHECK (name <> ''),
  role TEXT NOT NULL CHECK (role IN ('manager', 'seller')),
  password_hash TEXT NOT NULL CHECK (password_hash ~ '^scrypt:[a-f0-9]{32}:[a-f0-9]{64}$'),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Same model as the other tables: the server connects as the owner, and RLS without
-- policies keeps the table (and its password hashes) closed to the public Data API.
ALTER TABLE public.besto_users ENABLE ROW LEVEL SECURITY;
