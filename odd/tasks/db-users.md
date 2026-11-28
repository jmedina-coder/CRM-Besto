# db-users

Move CRM user profiles out of code and env vars into the database, so people and passwords are data.
Branch `feat/db-users`. Engram mirror (topic `odd/db-users/tasks`): pending, Engram MCP unavailable this session.

## Specs

- **S1** Users live in the database: "porfavor que los usuarios queden en la base de datos no quemado en el codigo". New table `besto_users` (id TEXT PK = lowercase login name, name TEXT, role TEXT CHECK in ('manager','seller'), password_hash TEXT in `scrypt:<32hex>:<64hex>` format, active BOOLEAN default true, created_at/updated_at TEXT ISO). RLS enabled with no policies. Created by a new migration in `supabase/migrations/` and by the idempotent bootstrap of both `server/store.ts` backends (Postgres and SQLite).
- **S2** No person id, name, or password env var in code: remove `SALES_USERS`, the `'jhon'|'pelos'|'alejandra'` union, `passwordVariables`, and every `CRM_<USER>_PASSWORD_HASH` read. `SalesUserId` becomes `string`. `CRM_SESSION_SECRET` stays.
- **S3** Login reads the user from `besto_users`. An unknown or inactive user gets the same 401 with the same timing (dummy scrypt), and login limits stay as they are. Session signing keeps mixing in the user's stored hash, so changing a password invalidates that user's sessions. An inactive user's existing sessions stop working.
- **S4** The client gets users from the server. An authenticated endpoint returns only active users as `{id, name, role}`, never hashes. `app/crm.tsx` and `app/lead-panels.tsx` use it for names, filters, and dropdowns. An id with no user, such as the history author `jhon`, is shown as its raw id.
- **S5** Assignee validation, manager scope, manager-only actions, and the import "Responsable" column use the active DB users. Import report counters are built from the users list, not hardcoded.
- **S6** Avatar colours are not keyed by user id in CSS. Derive a stable colour slot from the id.
- **S7** A maintenance script creates or updates a user (id, name, role, active) and sets the password from stdin, never from argv. It writes through the store, so it works against SQLite locally and against Postgres when `DATABASE_URL` is set. Tests seed users through the same path, or through an equivalent store-level seed.
- **S8** Profiles to seed in production: "tiene que haber tres perfiles, pelos, liz, aleja, stiven" (four named), "borra el perfil de jhon", "el encargado deja a liz". So liz = manager, and pelos, aleja, stiven = seller. jhon does not exist. Passwords must differ from the old CRM's: "por eso te pedi que cambiaras la contraseña en el desplegado".
- **S9** Migrate the old CRM data: "saca toda la info ya guardada en un anterior crm ... debemos migrar a este nuevo crm". 14 leads exported to `.data/migration/old-crm-leads.json` (gitignored).

## Tasks

| ID | Specs | Route / surface | Commit |
| --- | --- | --- | --- |
| T1 | S1, S2, S3, S4, S5, S6, S7 | Delegated writer: `server/store.ts`, `server/session.ts`, `server/leads.ts`, `server/lead-import.ts`, `app/model.ts`, `app/api/**`, `app/crm.tsx`, `app/lead-panels.tsx`, `app/globals.css`, `scripts/**`, `supabase/migrations/<new>_besto_users.sql`, `tests/**`, `README.md`, `.env.example` | a1e8e48 |
| T2 | S8 | Parent: generate passwords, seed Supabase `besto_users` with `scripts/set-user.ts` | done (data, see L9) |
| T3 | S9 | Parent: import the 14 leads into Supabase `besto_leads`, assignee `alejandra`→`aleja`, `jhon`→`liz`; activity authors `alejandra`→`aleja`, `jhon` kept as history | done (data, see L10) |
| T4 | S2, S8 | Parent: deploy; remove `CRM_*_PASSWORD_HASH` from both Vercel projects; verify login | done (main bca6163, see L13) |

## Log

- **L1** Original request (verbatim): "necesito que cambies la contraseña de los perfiles, tiene que haber tres perfiles, pelos, liz, aleja, stiven" / "y deja los periles en la bd"
- **L2** User: "borra el perfil de jhon". "el encargado deja a liz".
- **L3** User: "guarda los perfiles y saca toda la info ya guardada en un anterior crm que habian montado en "https://besto-crm.vercel.app" ese esta hackeado pero aun tiene datos que debemos migrar a este nuevo crm". Clarified: "hackeado" means ex-employee jhon still has access. "manejaba los mismos usuario con las mismas contraseña, por eso te pedi que cambiaras la contraseña en el desplegado y porfavor que los usuarios queden en la base de datos no quemado en el codigo"
- **L4** Evidence: the old CRM is the same app in another Vercel account. Logged in as the old manager and exported 14 leads (assignees: alejandra 12, jhon 2) and 27 activities (authors: alejandra 16, jhon 11). No injection patterns; max string field 72 chars.
- **L5** Decision: use a `besto_users` table in the pilot schema, not `crm.users`. No app code uses the `crm` schema yet, `crm.users` has no username and no manager/seller roles, and docs mark that wiring as future stories US-02-xx / US-07-06.
- **L6** Decision: keep `jhon` as a raw id in old activity history (S4) instead of rewriting authorship. Reassign jhon's leads to liz.
- **L7** T1 implemented (writer). `besto_users` migration `20261128100000_besto_users.sql` mirrored in both `server/store.ts` bootstraps; store `getUser/listUsers/upsertUser` (a new password or deactivation also deletes that user's sessions); `server/session.ts` reads users from the DB (inactive == unknown: same bucket, dummy scrypt, 401; signing key keeps the stored hash); new `GET /api/users` (session required, active `{id,name,role}` only); `SALES_USERS` and the env hash vars removed; assignee, import "Responsable" and import counters use active DB users; client loads users, avatar colour is `slot-N` from `avatarSlot(id)`; `scripts/set-user.ts` (stdin password, `--password-stdin`; SQLite by default, Postgres via `DATABASE_URL`; Node 22 needs `--experimental-strip-types`). RED observed first (all 11 security tests failed, `scripts/set-user.ts` MODULE_NOT_FOUND). Verified: `npm run check` pass, `npm run build` pass, `npm test` 184/184 pass (6 new security tests + api test seeded via the script). Not done: `.env.example` unreadable here (permission denied), so any `CRM_*_PASSWORD_HASH` lines still need removing; Postgres path not exercised against a live DB.
- **L8** Evidence: the verified TLS from `security/hardening` (`server/db-tls.ts`) rejects Supabase's pooler with `SELF_SIGNED_CERT_IN_CHAIN`. Its CA is "Supabase Root 2021 CA" (valid until 2031-04-26, SHA-256 80:70:25:AD…CA:FA), downloaded by the user from the dashboard to `.data/supabase-ca.crt`. Deploys need `DATABASE_CA_CERT`, or no one can log in.
- **L9** T2: seeded liz (manager), pelos, aleja and stiven (seller) in Supabase over verified TLS. First run stored a UTF-8 BOM from Windows PowerShell's pipe inside the hash; fixed by stripping a leading BOM in `scripts/set-user.ts` and resetting all four passwords. Supabase check: RLS on all `besto_*` tables, no anon/authenticated grants.
- **L10** T3: imported 14 leads via `store.insertMany` (14 inserted, 0 conflicts). Supabase now has aleja 12, liz 2, pelos 5 (pelos' leads were added in production meanwhile). Local E2E against Supabase: liz manager sees 19, pelos 5, aleja 12, stiven 0; `/api/users` returns no hashes; old password `pelos/789045` gets 401.
- **L11** Test infra: the `tests/api.test.mjs` cleanup failed with `EBUSY` on the SQLite WAL on Windows, which masked the real result. Added rm `maxRetries`; the test passes.
- **L13** T4: set `DATABASE_CA_CERT` (Supabase Root 2021 CA) in both Vercel projects, fast-forwarded `main` to `feat/db-users` (bca6163; it also ships `security/hardening` and `feat/data-model`) and pushed. Both deploys succeeded. Production check on crmbesto and crm-besto: liz 200 manager / 19 leads, pelos 200 / 5, aleja 200 / 12, stiven 200 / 0; old credentials jhon, pelos and alejandra get 401. `CRM_*_PASSWORD_HASH` values were blanked in Vercel ("removed"), because the MCP has no delete operation. Still open: `.env.example` (unreadable in this session) may still list them.
- **L12** Security stopgap in production: `CRM_JHON_PASSWORD_HASH` set to an invalid value in both Vercel projects and redeployed; `jhon` login returns 503 on both.
