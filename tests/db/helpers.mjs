// Shared helpers for the NDcrm+ data-model tests (tests/db/*.test.mjs).
//
// Stable API (other writers build on it; do not rename):
//
//   createDb({ only? })            -> Promise<PGlite>
//       Fresh in-memory PGlite with citext, pg_trgm and btree_gist loaded and
//       every supabase/migrations/*_crm_*.sql applied in filename order.
//       `only` (array of filename fragments, e.g. ['crm_catalog']) applies just
//       the matching files plus the always-required foundation file.
//       Fragments match against the migration file name, so ['core'] selects
//       crm_core.sql. A file's own prerequisites are NOT added automatically:
//       list them (e.g. ['core', 'catalog']).
//   crmMigrationFiles()            -> string[]  sorted migration file names (basenames)
//   MIGRATIONS_DIR                 -> absolute path of supabase/migrations
//   newWorkspace(db, name?, { seed? }) -> Promise<string>  inserts a workspace, returns its id.
//       seed: true also runs crm.seed_security_defaults(id) (roles + matrix).
//   newUser(db, email?)            -> Promise<string>  inserts a global user, returns its id.
//   newMember(db, { workspaceId, userId, roleKey }) -> Promise<string>
//       Creates a membership (seeds the workspace roles if the role is missing).
//   asTenant(db, { workspaceId, userId }, fn) -> Promise<any>
//       Runs fn(tx) in a transaction with SET LOCAL ROLE crm_app and
//       set_config('app.workspace_id'/'app.user_id', ..., true). Resolves with
//       fn's result; rolls back if fn throws. (Meaningful once RLS/grants exist.)
//       A failed statement aborts the transaction: do not keep querying after
//       catching an error inside fn.
//   sqlState(fn)                   -> Promise<string|null>
//       Awaits fn(); returns the PostgreSQL SQLSTATE of the error it throws, or
//       null when it succeeds. Handy for constraint tests:
//         assert.equal(await sqlState(() => db.query(...)), '23505');
//
// Owner connection (the PGlite instance itself) bypasses RLS: use it to test
// constraints. Use asTenant to test tenant isolation.
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'supabase', 'migrations');

const FOUNDATION = 'crm_foundation';

export function crmMigrationFiles() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{14}_crm_.+\.sql$/.test(f))
    .sort();
}

export async function createDb({ only } = {}) {
  const db = new PGlite({ extensions: { citext, pg_trgm, btree_gist } });
  await db.waitReady;
  let files = crmMigrationFiles();
  if (Array.isArray(only)) {
    files = files.filter((f) => f.includes(FOUNDATION) || only.some((frag) => f.includes(frag)));
  }
  for (const f of files) {
    try {
      await db.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
    } catch (err) {
      err.message = `migration ${f} failed: ${err.message}`;
      throw err;
    }
  }
  return db;
}

export async function newWorkspace(db, name = 'Workspace', { seed = false } = {}) {
  const slug = `ws-${randomUUID().slice(0, 12)}`;
  const { rows } = await db.query('INSERT INTO crm.workspaces (name, slug) VALUES ($1, $2) RETURNING id', [name, slug]);
  const id = rows[0].id;
  if (seed) await db.query('SELECT crm.seed_security_defaults($1)', [id]);
  return id;
}

export async function newUser(db, email) {
  const address = email ?? `user-${randomUUID().slice(0, 12)}@test.local`;
  const { rows } = await db.query('INSERT INTO crm.users (email, full_name) VALUES ($1, $2) RETURNING id', [address, address]);
  return rows[0].id;
}

export async function newMember(db, { workspaceId, userId, roleKey = 'ventas' }) {
  let role = await db.query('SELECT id FROM crm.roles WHERE workspace_id = $1 AND key = $2', [workspaceId, roleKey]);
  if (role.rows.length === 0) {
    await db.query('SELECT crm.seed_security_defaults($1)', [workspaceId]);
    role = await db.query('SELECT id FROM crm.roles WHERE workspace_id = $1 AND key = $2', [workspaceId, roleKey]);
  }
  const { rows } = await db.query(
    'INSERT INTO crm.memberships (workspace_id, user_id, role_id) VALUES ($1, $2, $3) RETURNING id',
    [workspaceId, userId, role.rows[0].id],
  );
  return rows[0].id;
}

export async function asTenant(db, { workspaceId, userId }, fn) {
  return db.transaction(async (tx) => {
    await tx.query('SET LOCAL ROLE crm_app');
    await tx.query("SELECT set_config('app.workspace_id', $1, true), set_config('app.user_id', $2, true)", [
      workspaceId ?? '',
      userId ?? '',
    ]);
    return fn(tx);
  });
}

export async function sqlState(fn) {
  try {
    await fn();
    return null;
  } catch (err) {
    return err?.code ?? 'UNKNOWN';
  }
}
