import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, crmMigrationFiles, newWorkspace, newUser, newMember, asTenant, sqlState } from './helpers.mjs';

let db;

before(async () => {
  db = await createDb({ only: [] });
});
after(async () => {
  await db?.close();
});

// PRD §7 matrix, copied independently from odd/tasks/data-model.md ("—" = no row).
const MATRIX = {
  'metrics.view': { founder: 'all', presidencia: 'all', ventas: 'own', marketing: 'area', asistencia: 'limited' },
  'team.manage': { founder: 'all', presidencia: 'all' },
  'leads.create': { founder: 'all', presidencia: 'all', ventas: 'all', marketing: 'all', asistencia: 'all' },
  'leads.assign': { founder: 'all', presidencia: 'all', ventas: 'limited', asistencia: 'authorized' },
  'deals.negotiate': { founder: 'all', presidencia: 'all', ventas: 'all', asistencia: 'limited' },
  'discounts.approve': { founder: 'all', presidencia: 'all' },
  'deals.close': { founder: 'all', presidencia: 'all', ventas: 'all' },
  'campaigns.manage': { founder: 'all', presidencia: 'all', ventas: 'read', marketing: 'all', asistencia: 'read' },
  'agenda.manage': { founder: 'all', presidencia: 'all', ventas: 'all', marketing: 'own', asistencia: 'all' },
  'data.export': { founder: 'all', presidencia: 'authorized' },
  'security.manage': { founder: 'all', presidencia: 'limited' },
};
const ROLES = ['founder', 'presidencia', 'ventas', 'marketing', 'asistencia'];

test('migrations apply from an empty database in order', async () => {
  const files = crmMigrationFiles();
  assert.ok(files.length >= 3, `expected at least 3 crm migrations, got ${files.length}`);
  assert.deepEqual(files, [...files].sort());
  const { rows } = await db.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'crm'`);
  assert.ok(rows[0].n >= 15);
});

test('organization and security tables exist', async () => {
  const expected = [
    'workspaces', 'organizations', 'users', 'memberships', 'teams', 'team_members', 'roles', 'permissions',
    'role_permissions', 'invitations', 'sessions', 'mfa_factors', 'login_attempts', 'audit_log',
  ];
  const { rows } = await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'crm'`);
  const have = new Set(rows.map((r) => r.table_name));
  for (const t of expected) assert.ok(have.has(t), `missing crm.${t}`);
});

test('every crm table has a PRD comment and tenant tables have UNIQUE (workspace_id, id)', async () => {
  const { rows: tables } = await db.query(`
    SELECT c.relname, obj_description(c.oid, 'pg_class') AS comment,
           EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'workspace_id' AND NOT a.attisdropped) AS tenant
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'crm' AND c.relkind = 'r'`);
  for (const t of tables) {
    assert.match(t.comment ?? '', /^PRD: /, `crm.${t.relname} needs COMMENT 'PRD: ...'`);
    if (!t.tenant || t.relname === '_base') continue;
    const { rows } = await db.query(
      `SELECT 1 FROM pg_constraint k
        WHERE k.conrelid = ('crm.' || quote_ident($1))::regclass AND k.contype = 'u'
          AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
                WHERE a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)) = ARRAY['id', 'workspace_id']`,
      [t.relname],
    );
    assert.equal(rows.length, 1, `crm.${t.relname} lacks UNIQUE (workspace_id, id)`);
  }
});

test('permission catalog holds exactly the PRD section 7 keys with their scopes', async () => {
  const { rows } = await db.query('SELECT key, scopes FROM crm.permissions ORDER BY key');
  assert.deepEqual(rows.map((r) => r.key), Object.keys(MATRIX).sort());
  for (const r of rows) {
    const used = new Set(Object.values(MATRIX[r.key]));
    assert.deepEqual(new Set(r.scopes), used, `scopes of ${r.key}`);
  }
});

test('seed_security_defaults creates the five system roles and the matrix cell by cell', async () => {
  const ws = await newWorkspace(db, 'Matrix');
  await db.query('SELECT crm.seed_security_defaults($1)', [ws]);

  const { rows: roles } = await db.query('SELECT key, is_system FROM crm.roles WHERE workspace_id = $1 ORDER BY key', [ws]);
  assert.deepEqual(roles.map((r) => r.key), [...ROLES].sort());
  assert.ok(roles.every((r) => r.is_system));

  const { rows } = await db.query(
    `SELECT r.key AS role_key, rp.permission_key, rp.scope
       FROM crm.role_permissions rp JOIN crm.roles r ON r.workspace_id = rp.workspace_id AND r.id = rp.role_id
      WHERE rp.workspace_id = $1`,
    [ws],
  );
  const got = new Map(rows.map((r) => [`${r.role_key}|${r.permission_key}`, r.scope]));
  let expectedRows = 0;
  for (const [perm, cells] of Object.entries(MATRIX)) {
    for (const role of ROLES) {
      const key = `${role}|${perm}`;
      if (cells[role]) {
        expectedRows += 1;
        assert.equal(got.get(key), cells[role], `${perm} for ${role}`);
      } else {
        assert.equal(got.has(key), false, `${perm} for ${role} must have no row`);
      }
    }
  }
  assert.equal(rows.length, expectedRows);
});

test('seed_security_defaults is idempotent and isolated per workspace', async () => {
  const a = await newWorkspace(db, 'A', { seed: true });
  const b = await newWorkspace(db, 'B');
  await db.query('SELECT crm.seed_security_defaults($1)', [a]);
  const count = async (ws) =>
    (await db.query('SELECT count(*)::int AS n FROM crm.role_permissions WHERE workspace_id = $1', [ws])).rows[0].n;
  assert.equal(await count(a), 39);
  assert.equal(await count(b), 0);
});

test('role_permissions rejects a scope the permission does not admit', async () => {
  const ws = await newWorkspace(db, 'Scopes', { seed: true });
  const { rows } = await db.query(`SELECT id FROM crm.roles WHERE workspace_id = $1 AND key = 'ventas'`, [ws]);
  const code = await sqlState(() =>
    db.query(`INSERT INTO crm.role_permissions (workspace_id, role_id, permission_key, scope) VALUES ($1, $2, 'team.manage', 'own')`, [ws, rows[0].id]),
  );
  assert.equal(code, '23514');
});

test('system roles cannot be deleted or re-keyed', async () => {
  const ws = await newWorkspace(db, 'System', { seed: true });
  assert.equal(await sqlState(() => db.query(`DELETE FROM crm.roles WHERE workspace_id = $1 AND key = 'founder'`, [ws])), '23001');
  assert.equal(await sqlState(() => db.query(`UPDATE crm.roles SET key = 'boss' WHERE workspace_id = $1 AND key = 'founder'`, [ws])), '23001');
  await db.query(`INSERT INTO crm.roles (workspace_id, key, name) VALUES ($1, 'custom', 'Custom')`, [ws]);
  await db.query(`DELETE FROM crm.roles WHERE workspace_id = $1 AND key = 'custom'`, [ws]);
});

test('audit_log rejects UPDATE, DELETE and TRUNCATE', async () => {
  const ws = await newWorkspace(db, 'Audit');
  const { rows } = await db.query(
    `INSERT INTO crm.audit_log (workspace_id, action, entity_type) VALUES ($1, 'insert', 'thing') RETURNING id`,
    [ws],
  );
  assert.equal(await sqlState(() => db.query(`UPDATE crm.audit_log SET action = 'update' WHERE id = $1`, [rows[0].id])), '42501');
  assert.equal(await sqlState(() => db.query(`DELETE FROM crm.audit_log WHERE id = $1`, [rows[0].id])), '42501');
  assert.equal(await sqlState(() => db.query('TRUNCATE crm.audit_log')), '42501');
  const left = await db.query('SELECT count(*)::int AS n FROM crm.audit_log WHERE id = $1', [rows[0].id]);
  assert.equal(left.rows[0].n, 1);
});

test('touch_row bumps revision, protects created_*, and fills actors; audit_row records changes', async () => {
  // The domain files carry no triggers; the hardening migration attaches them. Attach to a scratch table here.
  await db.exec(`
    CREATE TABLE crm.scratch_items (
      LIKE crm._base INCLUDING DEFAULTS,
      name text NOT NULL, archived_at timestamptz,
      PRIMARY KEY (id)
    );
    CREATE TRIGGER scratch_touch BEFORE INSERT OR UPDATE ON crm.scratch_items FOR EACH ROW EXECUTE FUNCTION crm.touch_row();
    CREATE TRIGGER scratch_audit AFTER INSERT OR UPDATE OR DELETE ON crm.scratch_items FOR EACH ROW EXECUTE FUNCTION crm.audit_row();
  `);
  const ws = await newWorkspace(db, 'Touch');
  const user = await newUser(db);
  const other = await newUser(db);

  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('app.workspace_id', $1, true), set_config('app.user_id', $2, true)`, [ws, user]);
    await tx.query(`INSERT INTO crm.scratch_items (name) VALUES ('first')`); // workspace_id from context default
  });
  const created = (await db.query('SELECT * FROM crm.scratch_items WHERE workspace_id = $1', [ws])).rows[0];
  assert.equal(created.revision, 1);
  assert.equal(created.created_by, user);
  assert.equal(created.updated_by, user);

  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('app.user_id', $1, true)`, [other]);
    await tx.query(`UPDATE crm.scratch_items SET name = 'second', created_by = NULL, created_at = now() - interval '1 year' WHERE id = $1`, [created.id]);
  });
  const updated = (await db.query('SELECT * FROM crm.scratch_items WHERE id = $1', [created.id])).rows[0];
  assert.equal(updated.revision, 2);
  assert.equal(updated.created_by, user, 'created_by is immutable');
  assert.equal(updated.created_at.getTime(), created.created_at.getTime(), 'created_at is immutable');
  assert.equal(updated.updated_by, other);
  assert.ok(updated.updated_at >= created.updated_at);

  await db.query(`UPDATE crm.scratch_items SET name = 'second' WHERE id = $1`, [created.id]); // no-op: not audited
  await db.query(`UPDATE crm.scratch_items SET archived_at = now() WHERE id = $1`, [created.id]);
  await db.query(`UPDATE crm.scratch_items SET archived_at = NULL WHERE id = $1`, [created.id]);
  await db.query(`DELETE FROM crm.scratch_items WHERE id = $1`, [created.id]);

  const { rows } = await db.query(
    `SELECT action, actor_user_id, entity_type, entity_id, before, after, changed_fields
       FROM crm.audit_log WHERE workspace_id = $1 AND entity_id = $2 ORDER BY created_at, action`,
    [ws, created.id],
  );
  assert.deepEqual(rows.map((r) => r.action).sort(), ['archive', 'delete', 'insert', 'restore', 'update']);
  const byAction = Object.fromEntries(rows.map((r) => [r.action, r]));
  assert.equal(byAction.insert.actor_user_id, user);
  assert.equal(byAction.insert.entity_type, 'scratch_items');
  assert.equal(byAction.insert.before, null);
  assert.equal(byAction.insert.after.name, 'first');
  assert.equal(byAction.update.actor_user_id, other);
  assert.deepEqual(byAction.update.changed_fields, ['name']);
  assert.equal(byAction.update.before.name, 'first');
  assert.equal(byAction.update.after.name, 'second');
  assert.equal(byAction.delete.after, null);
  assert.equal(byAction.delete.before.name, 'second');

  await db.exec('DROP TABLE crm.scratch_items');
});

test('audit_row logs workspace changes under the workspace id and skips global tables', async () => {
  await db.exec(`
    CREATE TRIGGER ws_audit_test AFTER INSERT OR UPDATE ON crm.workspaces FOR EACH ROW EXECUTE FUNCTION crm.audit_row();
    CREATE TRIGGER users_audit_test AFTER INSERT OR UPDATE ON crm.users FOR EACH ROW EXECUTE FUNCTION crm.audit_row();
  `);
  const ws = await newWorkspace(db, 'Audited');
  await newUser(db);
  await db.query(`UPDATE crm.workspaces SET name = 'Renamed' WHERE id = $1`, [ws]);
  const { rows } = await db.query(`SELECT action, entity_type, changed_fields FROM crm.audit_log WHERE workspace_id = $1 ORDER BY action`, [ws]);
  assert.deepEqual(rows.map((r) => r.action), ['insert', 'update']);
  assert.deepEqual(rows[1].changed_fields, ['name']);
  const users = await db.query(`SELECT 1 FROM crm.audit_log WHERE entity_type = 'users'`);
  assert.equal(users.rows.length, 0);
  await db.exec('DROP TRIGGER ws_audit_test ON crm.workspaces; DROP TRIGGER users_audit_test ON crm.users;');
});

test('session context helpers return NULL when unset or empty', async () => {
  const unset = await db.query('SELECT crm.current_workspace_id() AS w, crm.current_user_id() AS u');
  assert.equal(unset.rows[0].w, null);
  assert.equal(unset.rows[0].u, null);
  const ws = await newWorkspace(db);
  const user = await newUser(db);
  const got = await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('app.workspace_id', $1, true), set_config('app.user_id', '', true)`, [ws]);
    return (await tx.query('SELECT crm.current_workspace_id() AS w, crm.current_user_id() AS u')).rows[0];
  });
  assert.equal(got.w, ws);
  assert.equal(got.u, null);
  assert.ok(user);
});

test('asTenant switches to crm_app and sets the tenant context for the transaction only', async () => {
  const ws = await newWorkspace(db);
  const user = await newUser(db);
  const inside = await asTenant(db, { workspaceId: ws, userId: user }, async (tx) => {
    const { rows } = await tx.query('SELECT current_user AS role, crm.current_workspace_id() AS w, crm.current_user_id() AS u');
    return rows[0];
  });
  assert.deepEqual(inside, { role: 'crm_app', w: ws, u: user });
  const after = (await db.query('SELECT current_user AS role, crm.current_workspace_id() AS w')).rows[0];
  assert.notEqual(after.role, 'crm_app');
  assert.equal(after.w, null);
});

test('workspace slug is unique and users.email is case-insensitive unique', async () => {
  await db.query(`INSERT INTO crm.workspaces (name, slug) VALUES ('X', 'dup-slug')`);
  assert.equal(await sqlState(() => db.query(`INSERT INTO crm.workspaces (name, slug) VALUES ('Y', 'dup-slug')`)), '23505');
  assert.equal(await sqlState(() => db.query(`INSERT INTO crm.workspaces (name, slug) VALUES ('Y', 'Bad Slug')`)), '23514');
  await newUser(db, 'Person@Example.com');
  assert.equal(await sqlState(() => newUser(db, 'person@example.COM')), '23505');
});

test('memberships: one per user per workspace, role must be in the same workspace', async () => {
  const w1 = await newWorkspace(db, 'M1', { seed: true });
  const w2 = await newWorkspace(db, 'M2', { seed: true });
  const user = await newUser(db);
  await newMember(db, { workspaceId: w1, userId: user, roleKey: 'ventas' });
  assert.equal(await sqlState(() => newMember(db, { workspaceId: w1, userId: user, roleKey: 'marketing' })), '23505');

  const foreignRole = (await db.query(`SELECT id FROM crm.roles WHERE workspace_id = $1 AND key = 'ventas'`, [w2])).rows[0].id;
  const other = await newUser(db);
  const code = await sqlState(() =>
    db.query('INSERT INTO crm.memberships (workspace_id, user_id, role_id) VALUES ($1, $2, $3)', [w1, other, foreignRole]),
  );
  assert.equal(code, '23503');
});

test('team members must belong to the workspace of the team', async () => {
  const w1 = await newWorkspace(db, 'T1');
  const w2 = await newWorkspace(db, 'T2');
  const user = await newUser(db);
  await newMember(db, { workspaceId: w1, userId: user });
  const team1 = (await db.query(`INSERT INTO crm.teams (workspace_id, name) VALUES ($1, 'Sales') RETURNING id`, [w1])).rows[0].id;
  const team2 = (await db.query(`INSERT INTO crm.teams (workspace_id, name) VALUES ($1, 'Sales') RETURNING id`, [w2])).rows[0].id;
  await db.query('INSERT INTO crm.team_members (workspace_id, team_id, user_id) VALUES ($1, $2, $3)', [w1, team1, user]);
  assert.equal(await sqlState(() => db.query('INSERT INTO crm.team_members (workspace_id, team_id, user_id) VALUES ($1, $2, $3)', [w2, team2, user])), '23503');
  assert.equal(await sqlState(() => db.query('INSERT INTO crm.team_members (workspace_id, team_id, user_id) VALUES ($1, $2, $3)', [w1, team2, user])), '23503');
});

test('only one default organization per workspace', async () => {
  const ws = await newWorkspace(db, 'Org');
  await db.query(`INSERT INTO crm.organizations (workspace_id, name, is_default) VALUES ($1, 'Main', true)`, [ws]);
  assert.equal(await sqlState(() => db.query(`INSERT INTO crm.organizations (workspace_id, name, is_default) VALUES ($1, 'Other', true)`, [ws])), '23505');
  await db.query(`INSERT INTO crm.organizations (workspace_id, name) VALUES ($1, 'Other')`, [ws]);
});
