-- NDcrm+ data model, part 1: foundation (schema crm, role crm_app, helpers,
-- organization & security tables, permission catalog and role seeding).
--
-- Applies to PostgreSQL 15+ (Supabase) and PGlite. It never touches public.*.
-- Tenant FKs to workspaces, RLS, grants and the touch/audit triggers on domain
-- tables are added later by the hardening migration (see odd/tasks/data-model.md).

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE SCHEMA IF NOT EXISTS crm;
COMMENT ON SCHEMA crm IS 'NDcrm+ relational data model (PRD v1.0). Tenant tables carry workspace_id and are isolated by RLS.';

-- ---------------------------------------------------------------------------
-- Application role. The app connects as the owner and runs
--   SET LOCAL ROLE crm_app + set_config('app.workspace_id' / 'app.user_id', ..., true)
-- per transaction. crm_app never bypasses RLS.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_app') THEN
    CREATE ROLE crm_app NOLOGIN;
  END IF;
  BEGIN
    EXECUTE format('GRANT crm_app TO %I', current_user);
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'could not grant crm_app to %: %', current_user, SQLERRM;
  END;
END
$$;

GRANT USAGE ON SCHEMA crm TO crm_app;

-- Keep the schema away from the Supabase REST/GraphQL roles when they exist.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA crm FROM %I', r);
    END IF;
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- Session context helpers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION crm.current_workspace_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT nullif(current_setting('app.workspace_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION crm.current_user_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

COMMENT ON FUNCTION crm.current_workspace_id() IS 'Tenant id of the current transaction (app.workspace_id), NULL when unset.';
COMMENT ON FUNCTION crm.current_user_id() IS 'Acting user id of the current transaction (app.user_id), NULL when unset.';

-- ---------------------------------------------------------------------------
-- Template for editable tenant tables:
--   CREATE TABLE crm.x (LIKE crm._base INCLUDING DEFAULTS, ..., PRIMARY KEY (id), UNIQUE (workspace_id, id))
-- The primary key is NOT copied by LIKE: declare it in each table.
-- ---------------------------------------------------------------------------
CREATE TABLE crm._base (
  id           uuid        NOT NULL DEFAULT gen_random_uuid(),
  workspace_id uuid        NOT NULL DEFAULT crm.current_workspace_id(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,
  revision     integer     NOT NULL DEFAULT 1
);
COMMENT ON TABLE crm._base IS 'PRD: RNF-06, RNF-07. Template only (CREATE TABLE ... LIKE); holds no rows.';

-- ---------------------------------------------------------------------------
-- Trigger functions
-- ---------------------------------------------------------------------------

-- Generic updated_at setter for global tables that have no revision column.
CREATE OR REPLACE FUNCTION crm.set_updated() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

-- BEFORE INSERT OR UPDATE: maintains updated_at, revision (optimistic
-- concurrency) and created_by/updated_by from the session user. Columns that a
-- table does not have are skipped, so it is safe on any table.
CREATE OR REPLACE FUNCTION crm.touch_row() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  j     jsonb := to_jsonb(NEW);
  o     jsonb;
  patch jsonb := '{}'::jsonb;
  uid   uuid  := crm.current_user_id();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF j ? 'revision' THEN
      patch := patch || jsonb_build_object('revision', 1);
    END IF;
    IF j ? 'created_by' AND j->>'created_by' IS NULL AND uid IS NOT NULL THEN
      patch := patch || jsonb_build_object('created_by', uid);
    END IF;
    IF j ? 'updated_by' AND j->>'updated_by' IS NULL AND uid IS NOT NULL THEN
      patch := patch || jsonb_build_object('updated_by', uid);
    END IF;
  ELSE
    o := to_jsonb(OLD);
    IF j ? 'updated_at' THEN
      patch := patch || jsonb_build_object('updated_at', now());
    END IF;
    IF j ? 'revision' THEN
      patch := patch || jsonb_build_object('revision', (o->>'revision')::integer + 1);
    END IF;
    IF j ? 'updated_by' AND uid IS NOT NULL THEN
      patch := patch || jsonb_build_object('updated_by', uid);
    END IF;
    -- creation facts are immutable
    IF j ? 'created_at' THEN
      patch := patch || jsonb_build_object('created_at', o->'created_at');
    END IF;
    IF j ? 'created_by' THEN
      patch := patch || jsonb_build_object('created_by', o->'created_by');
    END IF;
  END IF;
  NEW := jsonb_populate_record(NEW, patch);
  RETURN NEW;
END
$$;

COMMENT ON FUNCTION crm.touch_row() IS 'BEFORE INSERT OR UPDATE trigger: updated_at, revision bump, created_by/updated_by (RNF-07).';

-- ---------------------------------------------------------------------------
-- audit_log (append-only for every role)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.audit_log (
  id             uuid        NOT NULL DEFAULT gen_random_uuid(),
  workspace_id   uuid        NOT NULL DEFAULT crm.current_workspace_id(),
  actor_user_id  uuid,
  action         text        NOT NULL,
  entity_type    text        NOT NULL,
  entity_id      uuid,
  before         jsonb,
  after          jsonb,
  changed_fields text[]      NOT NULL DEFAULT '{}',
  request_id     text,
  ip             text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audit_log_pkey PRIMARY KEY (id),
  CONSTRAINT audit_log_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT audit_log_action_check CHECK (action ~ '^[a-z][a-z0-9_.]*$'),
  CONSTRAINT audit_log_entity_type_check CHECK (btrim(entity_type) <> '')
);
-- actor_user_id has no FK on purpose: the log must outlive users and an FK
-- action (SET NULL) would be an UPDATE, which is forbidden.
CREATE INDEX idx_audit_log_ws_created ON crm.audit_log (workspace_id, created_at DESC);
CREATE INDEX idx_audit_log_entity ON crm.audit_log (workspace_id, entity_type, entity_id, created_at DESC);
CREATE INDEX idx_audit_log_actor ON crm.audit_log (workspace_id, actor_user_id, created_at DESC) WHERE actor_user_id IS NOT NULL;
COMMENT ON TABLE crm.audit_log IS 'PRD: RNF-07, CO-07, DD-13, DD-17. Append-only history of changes (who, what, before/after). UPDATE, DELETE and TRUNCATE are rejected for every role.';

CREATE OR REPLACE FUNCTION crm.reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'crm.% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = '42501';
END
$$;

CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON crm.audit_log
  FOR EACH ROW EXECUTE FUNCTION crm.reject_mutation();
CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON crm.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION crm.reject_mutation();
-- also enforced for replication-role sessions
ALTER TABLE crm.audit_log ENABLE ALWAYS TRIGGER audit_log_append_only;
ALTER TABLE crm.audit_log ENABLE ALWAYS TRIGGER audit_log_no_truncate;

-- AFTER INSERT OR UPDATE OR DELETE row trigger that appends to audit_log.
-- SECURITY DEFINER so crm_app needs no privilege on audit_log. Tables without a
-- tenant (users, sessions, ...) are skipped. A no-op update is not logged.
CREATE OR REPLACE FUNCTION crm.audit_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, crm, public, extensions
AS $$
DECLARE
  b       jsonb;
  a       jsonb;
  src     jsonb;
  ws      uuid;
  eid     uuid;
  changed text[];
  act     text;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN b := to_jsonb(OLD) - 'search'; END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN a := to_jsonb(NEW) - 'search'; END IF;
  src := coalesce(a, b);

  ws := nullif(src->>'workspace_id', '')::uuid;
  IF ws IS NULL AND TG_TABLE_NAME = 'workspaces' THEN
    ws := nullif(src->>'id', '')::uuid;
  END IF;
  IF ws IS NULL THEN
    RETURN NULL;
  END IF;
  eid := nullif(src->>'id', '')::uuid;

  IF TG_OP = 'INSERT' THEN
    act := 'insert';
    SELECT coalesce(array_agg(k ORDER BY k), '{}') INTO changed FROM jsonb_object_keys(a) AS k;
  ELSIF TG_OP = 'DELETE' THEN
    act := 'delete';
    SELECT coalesce(array_agg(k ORDER BY k), '{}') INTO changed FROM jsonb_object_keys(b) AS k;
  ELSE
    SELECT coalesce(array_agg(e.key ORDER BY e.key), '{}') INTO changed
      FROM jsonb_each(a) AS e
     WHERE b->e.key IS DISTINCT FROM e.value
       AND e.key NOT IN ('updated_at', 'revision', 'updated_by');
    IF cardinality(changed) = 0 THEN
      RETURN NULL;
    END IF;
    act := 'update';
    IF changed = ARRAY['archived_at'] THEN
      IF b->>'archived_at' IS NULL THEN act := 'archive'; ELSE act := 'restore'; END IF;
    END IF;
  END IF;

  INSERT INTO crm.audit_log
    (workspace_id, actor_user_id, action, entity_type, entity_id, before, after, changed_fields, request_id, ip)
  VALUES
    (ws, crm.current_user_id(), act, TG_TABLE_NAME, eid, b, a, changed,
     nullif(current_setting('app.request_id', true), ''),
     nullif(current_setting('app.client_ip', true), ''));
  RETURN NULL;
END
$$;

COMMENT ON FUNCTION crm.audit_row() IS 'AFTER row trigger: appends actor, action, entity, before/after and changed_fields to crm.audit_log.';

-- ---------------------------------------------------------------------------
-- Organization & security
-- ---------------------------------------------------------------------------

-- Tenant root: its own id is the tenant id (no workspace_id column).
CREATE TABLE crm.workspaces (
  id               uuid        NOT NULL DEFAULT gen_random_uuid(),
  name             text        NOT NULL,
  slug             text        NOT NULL,
  status           text        NOT NULL DEFAULT 'active',
  settings         jsonb       NOT NULL DEFAULT '{}',
  default_currency char(3)     NOT NULL DEFAULT 'COP',
  default_locale   text        NOT NULL DEFAULT 'es',
  timezone         text        NOT NULL DEFAULT 'America/Bogota',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  archived_at      timestamptz,
  revision         integer     NOT NULL DEFAULT 1,
  CONSTRAINT workspaces_pkey PRIMARY KEY (id),
  CONSTRAINT workspaces_slug_key UNIQUE (slug),
  CONSTRAINT workspaces_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT workspaces_slug_check CHECK (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  CONSTRAINT workspaces_status_check CHECK (status IN ('active', 'suspended')),
  CONSTRAINT workspaces_default_currency_check CHECK (default_currency ~ '^[A-Z]{3}$'),
  CONSTRAINT workspaces_default_locale_check CHECK (default_locale IN ('es', 'en'))
);
CREATE TRIGGER workspaces_touch BEFORE INSERT OR UPDATE ON crm.workspaces
  FOR EACH ROW EXECUTE FUNCTION crm.touch_row();
COMMENT ON TABLE crm.workspaces IS 'PRD: §11 Workspace, RNF-06. Tenant root (its id is the tenant id).';

CREATE TABLE crm.organizations (
  LIKE crm._base INCLUDING DEFAULTS,
  name        text    NOT NULL,
  legal_name  text,
  tax_id      text,
  is_default  boolean NOT NULL DEFAULT false,
  archived_at timestamptz,
  CONSTRAINT organizations_pkey PRIMARY KEY (id),
  CONSTRAINT organizations_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT organizations_name_check CHECK (btrim(name) <> '')
);
CREATE UNIQUE INDEX uq_organizations_default ON crm.organizations (workspace_id) WHERE is_default AND archived_at IS NULL;
COMMENT ON TABLE crm.organizations IS 'PRD: §11 Organization, §5.1. Legal/commercial organization(s) inside a workspace.';

-- GLOBAL (no workspace_id): one person, many workspaces through memberships.
CREATE TABLE crm.users (
  id            uuid        NOT NULL DEFAULT gen_random_uuid(),
  email         citext      NOT NULL,
  full_name     text,
  password_hash text,
  locale        text        NOT NULL DEFAULT 'es',
  timezone      text        NOT NULL DEFAULT 'America/Bogota',
  status        text        NOT NULL DEFAULT 'active',
  mfa_required  boolean     NOT NULL DEFAULT false,
  last_login_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_pkey PRIMARY KEY (id),
  CONSTRAINT users_email_key UNIQUE (email),
  CONSTRAINT users_email_check CHECK (email::text ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  CONSTRAINT users_locale_check CHECK (locale IN ('es', 'en')),
  CONSTRAINT users_status_check CHECK (status IN ('invited', 'active', 'disabled'))
);
CREATE TRIGGER users_set_updated BEFORE UPDATE ON crm.users
  FOR EACH ROW EXECUTE FUNCTION crm.set_updated();
COMMENT ON TABLE crm.users IS 'PRD: §11 User, §7. Global identity (no tenant). Access to a workspace is granted by crm.memberships.';

CREATE TABLE crm.roles (
  LIKE crm._base INCLUDING DEFAULTS,
  key         text    NOT NULL,
  name        text    NOT NULL,
  description text,
  is_system   boolean NOT NULL DEFAULT false,
  archived_at timestamptz,
  CONSTRAINT roles_pkey PRIMARY KEY (id),
  CONSTRAINT roles_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT roles_ws_key_key UNIQUE (workspace_id, key),
  CONSTRAINT roles_key_check CHECK (key ~ '^[a-z][a-z0-9_]*$'),
  CONSTRAINT roles_name_check CHECK (btrim(name) <> '')
);
COMMENT ON TABLE crm.roles IS 'PRD: §11 Role, §7. Roles are data, never code constants. is_system roles cannot be deleted or re-keyed.';

CREATE OR REPLACE FUNCTION crm.protect_system_role() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_system THEN
      RAISE EXCEPTION 'system role % cannot be deleted', OLD.key USING ERRCODE = '23001';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.is_system AND (NEW.key IS DISTINCT FROM OLD.key OR NOT NEW.is_system) THEN
    RAISE EXCEPTION 'system role % cannot be re-keyed or demoted', OLD.key USING ERRCODE = '23001';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER roles_protect_system BEFORE UPDATE OR DELETE ON crm.roles
  FOR EACH ROW EXECUTE FUNCTION crm.protect_system_role();

CREATE TABLE crm.memberships (
  LIKE crm._base INCLUDING DEFAULTS,
  user_id         uuid NOT NULL,
  organization_id uuid,
  role_id         uuid NOT NULL,
  status          text NOT NULL DEFAULT 'active',
  CONSTRAINT memberships_pkey PRIMARY KEY (id),
  CONSTRAINT memberships_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT memberships_ws_user_key UNIQUE (workspace_id, user_id),
  CONSTRAINT memberships_status_check CHECK (status IN ('active', 'suspended', 'revoked')),
  CONSTRAINT memberships_user_fk FOREIGN KEY (user_id) REFERENCES crm.users (id) ON DELETE RESTRICT,
  CONSTRAINT memberships_organization_fk FOREIGN KEY (workspace_id, organization_id)
    REFERENCES crm.organizations (workspace_id, id) ON DELETE SET NULL (organization_id),
  CONSTRAINT memberships_role_fk FOREIGN KEY (workspace_id, role_id)
    REFERENCES crm.roles (workspace_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_memberships_role ON crm.memberships (workspace_id, role_id);
CREATE INDEX idx_memberships_organization ON crm.memberships (workspace_id, organization_id) WHERE organization_id IS NOT NULL;
CREATE INDEX idx_memberships_user ON crm.memberships (user_id);
COMMENT ON TABLE crm.memberships IS 'PRD: §11 Membership, §7. A user belongs to a workspace with exactly one role.';

CREATE TABLE crm.teams (
  LIKE crm._base INCLUDING DEFAULTS,
  name        text NOT NULL,
  kind        text NOT NULL DEFAULT 'sales',
  archived_at timestamptz,
  CONSTRAINT teams_pkey PRIMARY KEY (id),
  CONSTRAINT teams_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT teams_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT teams_kind_check CHECK (kind IN ('sales', 'marketing', 'support', 'management', 'other'))
);
CREATE UNIQUE INDEX uq_teams_name ON crm.teams (workspace_id, lower(name)) WHERE archived_at IS NULL;
COMMENT ON TABLE crm.teams IS 'PRD: §7 team.manage, §5.1, CC-02. Commercial teams.';

CREATE TABLE crm.team_members (
  id           uuid        NOT NULL DEFAULT gen_random_uuid(),
  workspace_id uuid        NOT NULL DEFAULT crm.current_workspace_id(),
  team_id      uuid        NOT NULL,
  user_id      uuid        NOT NULL,
  is_lead      boolean     NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT team_members_pkey PRIMARY KEY (id),
  CONSTRAINT team_members_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT team_members_unique UNIQUE (workspace_id, team_id, user_id),
  CONSTRAINT team_members_team_fk FOREIGN KEY (workspace_id, team_id)
    REFERENCES crm.teams (workspace_id, id) ON DELETE CASCADE,
  -- the user must be a member of the same workspace
  CONSTRAINT team_members_member_fk FOREIGN KEY (workspace_id, user_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE RESTRICT
);
CREATE INDEX idx_team_members_user ON crm.team_members (workspace_id, user_id);
COMMENT ON TABLE crm.team_members IS 'PRD: §7 team.manage, §5.1. Users of a team (must be workspace members).';

-- GLOBAL catalog of permission keys.
CREATE TABLE crm.permissions (
  key         text   NOT NULL,
  module      text   NOT NULL,
  description text   NOT NULL,
  scopes      text[] NOT NULL,
  CONSTRAINT permissions_pkey PRIMARY KEY (key),
  CONSTRAINT permissions_key_check CHECK (key ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'),
  CONSTRAINT permissions_scopes_check CHECK (
    cardinality(scopes) > 0
    AND scopes <@ ARRAY['all', 'own', 'area', 'limited', 'authorized', 'read']::text[]
  )
);
COMMENT ON TABLE crm.permissions IS 'PRD: §7, §11 Permission. Global catalog of permission keys and the scopes each one admits.';

CREATE TABLE crm.role_permissions (
  LIKE crm._base INCLUDING DEFAULTS,
  role_id        uuid NOT NULL,
  permission_key text NOT NULL,
  scope          text NOT NULL,
  CONSTRAINT role_permissions_pkey PRIMARY KEY (id),
  CONSTRAINT role_permissions_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT role_permissions_unique UNIQUE (workspace_id, role_id, permission_key),
  CONSTRAINT role_permissions_scope_check CHECK (scope IN ('all', 'own', 'area', 'limited', 'authorized', 'read')),
  CONSTRAINT role_permissions_role_fk FOREIGN KEY (workspace_id, role_id)
    REFERENCES crm.roles (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT role_permissions_permission_fk FOREIGN KEY (permission_key)
    REFERENCES crm.permissions (key) ON DELETE RESTRICT
);
CREATE INDEX idx_role_permissions_permission ON crm.role_permissions (permission_key);
COMMENT ON TABLE crm.role_permissions IS 'PRD: §7. Permission matrix as data: which scope a role has on each permission (no row = no access).';

-- The scope must be one the permission admits.
CREATE OR REPLACE FUNCTION crm.check_role_permission_scope() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM crm.permissions p
     WHERE p.key = NEW.permission_key AND NEW.scope = ANY (p.scopes)
  ) THEN
    RAISE EXCEPTION 'scope % is not allowed for permission %', NEW.scope, NEW.permission_key
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER role_permissions_scope BEFORE INSERT OR UPDATE OF permission_key, scope ON crm.role_permissions
  FOR EACH ROW EXECUTE FUNCTION crm.check_role_permission_scope();

CREATE TABLE crm.invitations (
  LIKE crm._base INCLUDING DEFAULTS,
  email       citext      NOT NULL,
  role_id     uuid        NOT NULL,
  token_hash  text        NOT NULL,
  expires_at  timestamptz NOT NULL,
  accepted_at timestamptz,
  revoked_at  timestamptz,
  invited_by  uuid,
  CONSTRAINT invitations_pkey PRIMARY KEY (id),
  CONSTRAINT invitations_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT invitations_token_key UNIQUE (token_hash),
  CONSTRAINT invitations_email_check CHECK (email::text ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  CONSTRAINT invitations_expiry_check CHECK (expires_at > created_at),
  CONSTRAINT invitations_role_fk FOREIGN KEY (workspace_id, role_id)
    REFERENCES crm.roles (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT invitations_invited_by_fk FOREIGN KEY (workspace_id, invited_by)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (invited_by)
);
CREATE INDEX idx_invitations_role ON crm.invitations (workspace_id, role_id);
CREATE INDEX idx_invitations_email ON crm.invitations (workspace_id, email);
CREATE INDEX idx_invitations_invited_by ON crm.invitations (workspace_id, invited_by) WHERE invited_by IS NOT NULL;
COMMENT ON TABLE crm.invitations IS 'PRD: §7 team.manage, §5.1. Pending invitations to join a workspace (only the token hash is stored).';

-- GLOBAL: authentication sessions.
CREATE TABLE crm.sessions (
  id           uuid        NOT NULL DEFAULT gen_random_uuid(),
  user_id      uuid        NOT NULL,
  token_hash   text        NOT NULL,
  ip           text,
  user_agent   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  CONSTRAINT sessions_pkey PRIMARY KEY (id),
  CONSTRAINT sessions_token_hash_key UNIQUE (token_hash),
  CONSTRAINT sessions_user_fk FOREIGN KEY (user_id) REFERENCES crm.users (id) ON DELETE CASCADE
);
CREATE INDEX idx_sessions_user ON crm.sessions (user_id);
CREATE INDEX idx_sessions_expires ON crm.sessions (expires_at) WHERE revoked_at IS NULL;
COMMENT ON TABLE crm.sessions IS 'PRD: RNF-01, §7 security.manage. Global session store (only the token hash is stored).';

-- GLOBAL: second factor.
CREATE TABLE crm.mfa_factors (
  id              uuid        NOT NULL DEFAULT gen_random_uuid(),
  user_id         uuid        NOT NULL,
  kind            text        NOT NULL DEFAULT 'totp',
  secret_ref      text        NOT NULL,
  confirmed_at    timestamptz,
  recovery_hashes text[]      NOT NULL DEFAULT '{}',
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mfa_factors_pkey PRIMARY KEY (id),
  CONSTRAINT mfa_factors_kind_check CHECK (kind IN ('totp')),
  CONSTRAINT mfa_factors_user_fk FOREIGN KEY (user_id) REFERENCES crm.users (id) ON DELETE CASCADE
);
CREATE INDEX idx_mfa_factors_user ON crm.mfa_factors (user_id);
COMMENT ON TABLE crm.mfa_factors IS 'PRD: RNF-01, §7 security.manage. TOTP factors; the secret lives in an external store (secret_ref).';

-- GLOBAL: login throttling buckets.
CREATE TABLE crm.login_attempts (
  bucket     text    NOT NULL,
  attempts   integer NOT NULL DEFAULT 0,
  expires_at bigint  NOT NULL,
  CONSTRAINT login_attempts_pkey PRIMARY KEY (bucket),
  CONSTRAINT login_attempts_attempts_check CHECK (attempts >= 0)
);
CREATE INDEX idx_login_attempts_expires ON crm.login_attempts (expires_at);
COMMENT ON TABLE crm.login_attempts IS 'PRD: RNF-01. Login throttling buckets (expires_at is epoch milliseconds).';

-- ---------------------------------------------------------------------------
-- Permission catalog (PRD §7 matrix keys) -- global, idempotent
-- ---------------------------------------------------------------------------
INSERT INTO crm.permissions (key, module, description, scopes) VALUES
  ('metrics.view',      'dashboard', 'View metrics and dashboards',                     ARRAY['all', 'own', 'area', 'limited']),
  ('team.manage',       'team',      'Manage users, teams, roles and invitations',      ARRAY['all']),
  ('leads.create',      'leads',     'Create leads and capture contacts',               ARRAY['all']),
  ('leads.assign',      'leads',     'Assign and reassign leads',                       ARRAY['all', 'limited', 'authorized']),
  ('deals.negotiate',   'pipeline',  'Negotiate deals and prepare proposals',           ARRAY['all', 'limited']),
  ('discounts.approve', 'pipeline',  'Approve discounts above the allowed threshold',   ARRAY['all']),
  ('deals.close',       'pipeline',  'Close deals as won or lost',                      ARRAY['all']),
  ('campaigns.manage',  'marketing', 'Manage campaigns, costs and attribution',         ARRAY['all', 'read']),
  ('agenda.manage',     'agenda',    'Manage tasks, meetings and the agenda',           ARRAY['all', 'own']),
  ('data.export',       'data',      'Export data out of the system',                   ARRAY['all', 'authorized']),
  ('security.manage',   'security',  'Manage security settings, audit and sessions',    ARRAY['all', 'limited'])
ON CONFLICT (key) DO UPDATE
  SET module = EXCLUDED.module, description = EXCLUDED.description, scopes = EXCLUDED.scopes;

-- ---------------------------------------------------------------------------
-- Default roles and the PRD §7 matrix for one workspace (idempotent)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION crm.seed_security_defaults(p_workspace uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO crm.roles (workspace_id, key, name, description, is_system) VALUES
    (p_workspace, 'founder',     'Founder',     'Full control of the workspace',                 true),
    (p_workspace, 'presidencia', 'Presidencia', 'Executive management with controlled exports',  true),
    (p_workspace, 'ventas',      'Ventas',      'Sales team',                                    true),
    (p_workspace, 'marketing',   'Marketing',   'Marketing and campaigns',                       true),
    (p_workspace, 'asistencia',  'Asistencia',  'Commercial assistance and support',             true)
  ON CONFLICT (workspace_id, key) DO NOTHING;

  -- A missing cell in the PRD §7 matrix ("—") simply has no row here.
  INSERT INTO crm.role_permissions (workspace_id, role_id, permission_key, scope)
  SELECT p_workspace, r.id, m.permission_key, m.scope
    FROM (VALUES
      ('founder',     'metrics.view',      'all'),
      ('presidencia', 'metrics.view',      'all'),
      ('ventas',      'metrics.view',      'own'),
      ('marketing',   'metrics.view',      'area'),
      ('asistencia',  'metrics.view',      'limited'),

      ('founder',     'team.manage',       'all'),
      ('presidencia', 'team.manage',       'all'),

      ('founder',     'leads.create',      'all'),
      ('presidencia', 'leads.create',      'all'),
      ('ventas',      'leads.create',      'all'),
      ('marketing',   'leads.create',      'all'),
      ('asistencia',  'leads.create',      'all'),

      ('founder',     'leads.assign',      'all'),
      ('presidencia', 'leads.assign',      'all'),
      ('ventas',      'leads.assign',      'limited'),
      ('asistencia',  'leads.assign',      'authorized'),

      ('founder',     'deals.negotiate',   'all'),
      ('presidencia', 'deals.negotiate',   'all'),
      ('ventas',      'deals.negotiate',   'all'),
      ('asistencia',  'deals.negotiate',   'limited'),

      ('founder',     'discounts.approve', 'all'),
      ('presidencia', 'discounts.approve', 'all'),

      ('founder',     'deals.close',       'all'),
      ('presidencia', 'deals.close',       'all'),
      ('ventas',      'deals.close',       'all'),

      ('founder',     'campaigns.manage',  'all'),
      ('presidencia', 'campaigns.manage',  'all'),
      ('ventas',      'campaigns.manage',  'read'),
      ('marketing',   'campaigns.manage',  'all'),
      ('asistencia',  'campaigns.manage',  'read'),

      ('founder',     'agenda.manage',     'all'),
      ('presidencia', 'agenda.manage',     'all'),
      ('ventas',      'agenda.manage',     'all'),
      ('marketing',   'agenda.manage',     'own'),
      ('asistencia',  'agenda.manage',     'all'),

      ('founder',     'data.export',       'all'),
      ('presidencia', 'data.export',       'authorized'),

      ('founder',     'security.manage',   'all'),
      ('presidencia', 'security.manage',   'limited')
    ) AS m (role_key, permission_key, scope)
    JOIN crm.roles r ON r.workspace_id = p_workspace AND r.key = m.role_key
  ON CONFLICT (workspace_id, role_id, permission_key) DO NOTHING;
END
$$;

COMMENT ON FUNCTION crm.seed_security_defaults(uuid) IS 'Creates the five system roles and the PRD §7 permission matrix for a workspace. Idempotent.';
