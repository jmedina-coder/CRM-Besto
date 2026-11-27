-- NDcrm+ data model, finalization (T5): tenant isolation, privileges and triggers.
-- PRD: RNF-06 (multi-tenant isolation), RNF-07 (audit), CO-01 / RNF-13 (archive, controlled deletion).
--
-- Domain migrations only create tables, constraints and indexes. This file applies the
-- cross-cutting protection to EVERY table of schema crm that has a workspace_id column, through
-- one idempotent function. Any later migration that adds a tenant table must end with
--   SELECT crm.harden_tenant_tables();
-- and tests/db/invariants.test.mjs fails if a tenant table is left unprotected.
--
-- Runtime model: the application connects as the database owner and, per transaction, runs
--   SET LOCAL ROLE crm_app;
--   SELECT set_config('app.workspace_id', '<uuid>', true), set_config('app.user_id', '<uuid>', true);
-- The owner bypasses RLS by design (migrations, workspace provisioning, authentication). crm_app
-- sees and writes only rows of the workspace in context, and sees nothing without context.

-- True when relation `rel` has a live column named `col`.
CREATE OR REPLACE FUNCTION crm._has_column(rel regclass, col text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM pg_attribute a
    WHERE a.attrelid = rel AND a.attname = col AND a.attnum > 0 AND NOT a.attisdropped
  )
$$;

-- True when table `rel` already has a trigger that executes function `fn`.
CREATE OR REPLACE FUNCTION crm._has_trigger_fn(rel regclass, fn regprocedure) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = rel AND g.tgfoid = fn AND NOT g.tgisinternal)
$$;

CREATE OR REPLACE FUNCTION crm.harden_tenant_tables() RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  t        record;
  rel      regclass;
  hardened integer := 0;
  -- Row changes of these tables are not mirrored into audit_log: they are append-only event or
  -- history streams (or very high volume) and already record who/when themselves.
  no_audit constant text[] := ARRAY[
    'audit_log', 'activities', 'messages', 'webhook_deliveries', 'executions', 'notifications',
    'deal_stage_history', 'lead_scores', 'health_scores', 'campaign_costs', 'evidence'
  ];
BEGIN
  FOR t IN
    SELECT c.relname AS name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'crm'
      AND c.relkind IN ('r', 'p')
      AND c.relname <> '_base'
      AND crm._has_column(c.oid::regclass, 'workspace_id')
    ORDER BY c.relname
  LOOP
    rel := format('crm.%I', t.name)::regclass;

    -- 1. Every tenant row belongs to an existing workspace. RESTRICT: workspaces are archived,
    --    never cascaded away (audit_log is append-only and would block a cascade anyway).
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint k
      WHERE k.conrelid = rel AND k.contype = 'f' AND k.confrelid = 'crm.workspaces'::regclass
        AND array_length(k.conkey, 1) = 1
        AND k.conkey[1] = (SELECT attnum FROM pg_attribute WHERE attrelid = rel AND attname = 'workspace_id')
    ) THEN
      EXECUTE format(
        'ALTER TABLE crm.%I ADD CONSTRAINT %I FOREIGN KEY (workspace_id) REFERENCES crm.workspaces (id) ON DELETE RESTRICT',
        t.name, t.name || '_workspace_fk');
    END IF;

    -- 2. Row level security: crm_app only sees and writes the workspace in context.
    EXECUTE format('ALTER TABLE crm.%I ENABLE ROW LEVEL SECURITY', t.name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON crm.%I', t.name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON crm.%I FOR ALL TO crm_app '
      'USING (workspace_id = crm.current_workspace_id()) '
      'WITH CHECK (workspace_id = crm.current_workspace_id())', t.name);

    -- 3. Privileges. audit_log is read-only for the application (rows are written by the
    --    SECURITY DEFINER audit trigger). Entities that can be archived are never deleted by the
    --    application (CO-01, RNF-13); other tables (links, configuration) may be.
    EXECUTE format('REVOKE ALL ON crm.%I FROM crm_app', t.name);
    IF t.name = 'audit_log' THEN
      EXECUTE format('GRANT SELECT ON crm.%I TO crm_app', t.name);
    ELSIF crm._has_column(rel, 'archived_at') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON crm.%I TO crm_app', t.name);
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON crm.%I TO crm_app', t.name);
    END IF;

    -- 4. updated_at / revision / created_by / updated_by bookkeeping.
    IF crm._has_column(rel, 'updated_at') AND NOT crm._has_trigger_fn(rel, 'crm.touch_row()'::regprocedure) THEN
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON crm.%I FOR EACH ROW EXECUTE FUNCTION crm.touch_row()',
        t.name || '_touch', t.name);
    END IF;

    -- 5. Audit trail (RNF-07).
    IF NOT (t.name = ANY (no_audit)) AND NOT crm._has_trigger_fn(rel, 'crm.audit_row()'::regprocedure) THEN
      EXECUTE format(
        'CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON crm.%I FOR EACH ROW EXECUTE FUNCTION crm.audit_row()',
        t.name || '_audit', t.name);
    END IF;

    hardened := hardened + 1;
  END LOOP;
  RETURN hardened;
END
$$;

COMMENT ON FUNCTION crm.harden_tenant_tables() IS
  'Idempotent. Applies workspace FK, RLS tenant policy, crm_app privileges and touch/audit triggers to every crm table with a workspace_id column. Run it at the end of any migration that adds tenant tables. PRD: RNF-06, RNF-07.';
REVOKE EXECUTE ON FUNCTION crm.harden_tenant_tables() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Tables without a workspace_id column
-- ---------------------------------------------------------------------------

-- workspaces: the application may read its own workspace and edit its settings, nothing else.
ALTER TABLE crm.workspaces ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS workspace_self_read ON crm.workspaces;
DROP POLICY IF EXISTS workspace_self_update ON crm.workspaces;
CREATE POLICY workspace_self_read ON crm.workspaces FOR SELECT TO crm_app
  USING (id = crm.current_workspace_id());
CREATE POLICY workspace_self_update ON crm.workspaces FOR UPDATE TO crm_app
  USING (id = crm.current_workspace_id()) WITH CHECK (id = crm.current_workspace_id());
REVOKE ALL ON crm.workspaces FROM crm_app;
GRANT SELECT ON crm.workspaces TO crm_app;
GRANT UPDATE (name, settings, default_currency, default_locale, timezone) ON crm.workspaces TO crm_app;
CREATE TRIGGER workspaces_audit AFTER INSERT OR UPDATE OR DELETE ON crm.workspaces
  FOR EACH ROW EXECUTE FUNCTION crm.audit_row();

-- users: global identities. The application only sees members of the workspace in context and
-- never the password hash. Creating users or changing credentials is an owner-side operation.
ALTER TABLE crm.users ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS members_visible ON crm.users;
CREATE POLICY members_visible ON crm.users FOR SELECT TO crm_app
  USING (EXISTS (
    SELECT 1 FROM crm.memberships m
    WHERE m.user_id = users.id AND m.workspace_id = crm.current_workspace_id()
  ));
REVOKE ALL ON crm.users FROM crm_app;
GRANT SELECT (id, email, full_name, locale, timezone, status, mfa_required, last_login_at, created_at, updated_at)
  ON crm.users TO crm_app;

-- permissions: global read-only catalog of permission keys.
REVOKE ALL ON crm.permissions FROM crm_app;
GRANT SELECT ON crm.permissions TO crm_app;

-- Authentication internals are reachable only through the owner connection (login flow).
-- RLS without any policy is a second barrier in case a privilege is ever granted by mistake.
ALTER TABLE crm.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.mfa_factors ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.login_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON crm.sessions, crm.mfa_factors, crm.login_attempts FROM crm_app;

-- Protect everything that exists at this point of the migration chain.
SELECT crm.harden_tenant_tables();
