// Cross-cutting invariants of the crm schema (T5): tenant isolation, privileges, audit trail,
// provisioning and PRD §11 coverage. Runs against the WHOLE migration chain.
//
// CRM_TEST_ONLY="core,integrations,catalog,sales,execution,tenant_hardening,seed_functions" limits the
// migrations (used only while the schema is being assembled); PRD coverage is skipped then.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { asTenant, createDb, newMember, newUser, newWorkspace, sqlState } from "./helpers.mjs";

const only = process.env.CRM_TEST_ONLY ? process.env.CRM_TEST_ONLY.split(",") : undefined;
let db;
let A; // { workspaceId, userId }
let B;

const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];

before(async () => {
  db = await createDb(only ? { only } : undefined);
  for (const [name, slot] of [["a", "A"], ["b", "B"]]) {
    const workspaceId = (await one("SELECT crm.create_workspace($1, $2) AS id", [`Workspace ${name}`, `ws-${name}`])).id;
    const userId = await newUser(db);
    await newMember(db, { workspaceId, userId, roleKey: "founder" });
    (slot === "A" ? (A = { workspaceId, userId }) : (B = { workspaceId, userId }));
  }
  // one company per tenant, created by the owner connection
  for (const ws of [A, B]) {
    await db.query("INSERT INTO crm.companies (workspace_id, legal_name) VALUES ($1, $2)", [ws.workspaceId, `Empresa de ${ws.workspaceId.slice(0, 4)}`]);
  }
}, { timeout: 120_000 });

after(async () => { await db?.close(); });

test("every table with workspace_id is protected: workspace FK, RLS and a tenant policy", async () => {
  const unprotected = (await db.query(`
    SELECT c.relname AS name,
           c.relrowsecurity AS rls,
           EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation') AS policy,
           EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'f' AND k.confrelid = 'crm.workspaces'::regclass) AS fk
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'crm' AND c.relkind = 'r' AND c.relname <> '_base'
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'workspace_id' AND NOT a.attisdropped)
  `)).rows.filter((t) => !(t.rls && t.policy && t.fk));
  assert.deepEqual(unprotected.map((t) => t.name), []);
});

test("harden_tenant_tables() is idempotent", async () => {
  const count = async () => Number((await one(`SELECT (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal)
    + (SELECT count(*) FROM pg_policy) + (SELECT count(*) FROM pg_constraint) AS n`)).n);
  const before = await count();
  const first = (await one("SELECT crm.harden_tenant_tables() AS n")).n;
  const second = (await one("SELECT crm.harden_tenant_tables() AS n")).n;
  assert.equal(first, second);
  assert.equal(await count(), before);
});

test("the application role sees only its own workspace, and nothing without context", async () => {
  const seenByA = await asTenant(db, A, async (tx) => (await tx.query("SELECT workspace_id FROM crm.companies")).rows);
  assert.equal(seenByA.length, 1);
  assert.equal(seenByA[0].workspace_id, A.workspaceId);

  await db.exec("SET ROLE crm_app");
  try {
    assert.equal(Number((await one("SELECT count(*) AS n FROM crm.companies")).n), 0);
  } finally {
    await db.exec("RESET ROLE");
  }
});

test("a tenant cannot write into another tenant", async () => {
  const insertIntoB = await sqlState(() => asTenant(db, A, (tx) =>
    tx.query("INSERT INTO crm.companies (workspace_id, legal_name) VALUES ($1, 'Intrusa')", [B.workspaceId])));
  assert.equal(insertIntoB, "42501");

  const changed = await asTenant(db, A, async (tx) =>
    (await tx.query("UPDATE crm.companies SET legal_name = 'Hackeada' WHERE workspace_id = $1", [B.workspaceId])).affectedRows);
  assert.equal(changed, 0);
  assert.notEqual((await one("SELECT legal_name AS n FROM crm.companies WHERE workspace_id = $1", [B.workspaceId])).n, "Hackeada");
});

test("entities that can be archived cannot be deleted by the application; plain tables can", async () => {
  assert.equal(await sqlState(() => asTenant(db, A, (tx) => tx.query("DELETE FROM crm.companies"))), "42501");
  const deleted = await asTenant(db, A, async (tx) => {
    await tx.query("INSERT INTO crm.tags (name) VALUES ('temporal')");
    return (await tx.query("DELETE FROM crm.tags WHERE name = 'temporal'")).affectedRows;
  });
  assert.equal(deleted, 1);
});

test("changes are audited, bump the revision and record the actor; the log is read-only for the app", async () => {
  const id = await asTenant(db, A, async (tx) => {
    const row = (await tx.query("INSERT INTO crm.companies (legal_name) VALUES ('Auditada SAS') RETURNING id, revision")).rows[0];
    assert.equal(row.revision, 1);
    return row.id;
  });
  const bumped = await asTenant(db, A, async (tx) =>
    (await tx.query("UPDATE crm.companies SET city = 'Bogotá' WHERE id = $1 RETURNING revision, updated_by", [id])).rows[0]);
  assert.equal(bumped.revision, 2);
  assert.equal(bumped.updated_by, A.userId);

  const log = (await db.query(
    "SELECT action, actor_user_id, changed_fields FROM crm.audit_log WHERE entity_type = 'companies' AND entity_id = $1 ORDER BY created_at, id", [id])).rows;
  assert.equal(log.length, 2);
  assert.match(log[0].action, /^(create|insert)$/);
  assert.equal(log[1].action, "update");
  assert.ok(log[1].changed_fields.includes("city"));
  assert.ok(log.every((entry) => entry.actor_user_id === A.userId));

  const visible = await asTenant(db, A, async (tx) => Number((await tx.query("SELECT count(*) AS n FROM crm.audit_log")).rows[0].n));
  assert.ok(visible >= 2);
  const forged = await sqlState(() => asTenant(db, A, (tx) =>
    tx.query("INSERT INTO crm.audit_log (action, entity_type) VALUES ('update', 'companies')")));
  assert.equal(forged, "42501");
  const tampered = await sqlState(() => db.query("UPDATE crm.audit_log SET action = 'delete'"));
  assert.equal(tampered, "42501");
});

test("users are visible only as members, without credentials; sessions are not reachable", async () => {
  const members = await asTenant(db, A, async (tx) => (await tx.query("SELECT id FROM crm.users")).rows.map((r) => r.id));
  assert.deepEqual(members, [A.userId]);
  assert.equal(await sqlState(() => asTenant(db, A, (tx) => tx.query("SELECT password_hash FROM crm.users"))), "42501");
  assert.equal(await sqlState(() => asTenant(db, A, (tx) => tx.query("SELECT * FROM crm.sessions"))), "42501");
  assert.equal(await sqlState(() => asTenant(db, A, (tx) => tx.query("SELECT * FROM crm.mfa_factors"))), "42501");
});

test("create_workspace provisions the PRD defaults", async () => {
  const ws = A.workspaceId;
  const count = async (table, where = "") => Number((await one(`SELECT count(*) AS n FROM crm.${table} WHERE workspace_id = $1 ${where}`, [ws])).n);
  assert.equal(await count("roles"), 5);
  assert.equal(await count("role_permissions"), 39);
  assert.equal(await count("organizations", "AND is_default"), 1);
  assert.equal(await count("lead_sources"), 9);
  assert.equal(await count("loss_reasons", "AND kind = 'lead'"), 6);
  assert.equal(await count("loss_reasons", "AND kind = 'deal'"), 5);
  const stages = (await db.query(
    `SELECT s.name, s.kind FROM crm.pipeline_stages s JOIN crm.pipelines p ON p.id = s.pipeline_id AND p.workspace_id = s.workspace_id
     WHERE p.workspace_id = $1 AND p.is_default ORDER BY s.position`, [ws])).rows;
  assert.deepEqual(stages.map((s) => s.name), ["Prospección", "Contacto", "Demostración", "Negociación", "Ganado", "Perdido"]);
  assert.deepEqual(stages.map((s) => s.kind), ["open", "open", "open", "open", "won", "lost"]);
  const maxScore = Number((await one("SELECT sum(weight) AS n FROM crm.scoring_rules WHERE workspace_id = $1", [ws])).n);
  assert.ok(maxScore <= 100);
  const founder = await one(`SELECT r.key FROM crm.memberships m JOIN crm.roles r ON r.id = m.role_id AND r.workspace_id = m.workspace_id
    WHERE m.workspace_id = $1 AND m.user_id = $2`, [ws, A.userId]);
  assert.equal(founder.key, "founder");
});

test("seed_sales_defaults is idempotent and provisioning is owner-only", async () => {
  const before = Number((await one("SELECT count(*) AS n FROM crm.lead_sources WHERE workspace_id = $1", [A.workspaceId])).n);
  await db.query("SELECT crm.seed_sales_defaults($1)", [A.workspaceId]);
  assert.equal(Number((await one("SELECT count(*) AS n FROM crm.lead_sources WHERE workspace_id = $1", [A.workspaceId])).n), before);
  assert.equal(Number((await one("SELECT count(*) AS n FROM crm.pipelines WHERE workspace_id = $1 AND is_default", [A.workspaceId])).n), 1);

  assert.equal(await sqlState(() => asTenant(db, A, (tx) => tx.query("SELECT crm.create_workspace('X', 'x-ws')"))), "42501");
  assert.equal(await sqlState(() => asTenant(db, A, (tx) => tx.query("SELECT crm.seed_sales_defaults($1)", [B.workspaceId]))), "42501");
});

test("two workspaces get independent, identical defaults", async () => {
  const sig = async (ws) => (await one(`SELECT
      (SELECT count(*) FROM crm.roles WHERE workspace_id = $1) AS roles,
      (SELECT count(*) FROM crm.pipeline_stages WHERE workspace_id = $1) AS stages`, [ws]));
  assert.deepEqual(await sig(A.workspaceId), await sig(B.workspaceId));
});

test("PRD §11: every entity of the data model exists as a table", { skip: Boolean(only) }, async () => {
  const entities = [
    "workspaces", "organizations", "users", "memberships", "roles", "permissions", "audit_log",
    "companies", "branches", "people", "relationships", "leads", "deals", "pipelines", "pipeline_stages",
    "products", "plans", "offers", "price_versions", "tasks", "activities", "notes", "meetings",
    "conversations", "messages", "consents", "campaigns", "attributions", "referrals",
    "data_sources", "evidence", "enrichments", "lead_scores", "workflows", "triggers", "actions", "executions",
    "revenue_events", "commissions", "sales_goals", "customers", "subscription_references", "health_scores",
    "custom_fields", "field_values", "saved_views", "integrations", "webhooks", "external_mappings",
  ];
  const existing = new Set((await db.query("SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'crm' AND c.relkind = 'r'")).rows.map((r) => r.relname));
  assert.equal(entities.length, 49);
  assert.deepEqual(entities.filter((name) => !existing.has(name)), []);
});
