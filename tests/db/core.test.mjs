import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDb, newWorkspace, newMember, newUser, sqlState } from './helpers.mjs';

let db;

before(async () => {
  db = await createDb({ only: ['core', 'integrations'] });
});
after(async () => {
  await db?.close();
});

const company = async (ws, fields = {}) => {
  const f = { legal_name: `Empresa ${randomUUID().slice(0, 8)} SAS`, ...fields };
  const keys = Object.keys(f);
  const { rows } = await db.query(
    `INSERT INTO crm.companies (workspace_id, ${keys.join(', ')}) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`,
    [ws, ...keys.map((k) => f[k])],
  );
  return rows[0].id;
};
const person = async (ws, fullName = `Persona ${randomUUID().slice(0, 8)}`) =>
  (await db.query('INSERT INTO crm.people (workspace_id, full_name) VALUES ($1, $2) RETURNING id', [ws, fullName])).rows[0].id;
const relationship = (ws, companyId, personId, fields = {}) => {
  const f = { role_kind: 'manager', ...fields };
  const keys = Object.keys(f);
  return db.query(
    `INSERT INTO crm.relationships (workspace_id, company_id, person_id, ${keys.join(', ')}) VALUES ($1, $2, $3, ${keys.map((_, i) => `$${i + 4}`).join(', ')}) RETURNING id`,
    [ws, companyId, personId, ...keys.map((k) => f[k])],
  );
};
const integration = async (ws, kind = 'whatsapp', name = `int-${randomUUID().slice(0, 6)}`) =>
  (await db.query('INSERT INTO crm.integrations (workspace_id, kind, name) VALUES ($1, $2, $3) RETURNING id', [ws, kind, name])).rows[0].id;

test('core and integration tables exist with the contract names', async () => {
  const expected = [
    'territories', 'tags', 'taggings', 'companies', 'branches', 'people', 'person_emails', 'person_phones',
    'relationships', 'consents', 'duplicate_candidates', 'files', 'file_links', 'import_jobs', 'export_requests',
    'integrations', 'webhooks', 'webhook_deliveries', 'external_mappings',
  ];
  const { rows } = await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'crm'`);
  const have = new Set(rows.map((r) => r.table_name));
  for (const t of expected) assert.ok(have.has(t), `missing crm.${t}`);
});

test('editable tables carry the _base columns and every tenant FK is composite', async () => {
  const { rows } = await db.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'crm' AND table_name = 'companies'`,
  );
  const cols = new Set(rows.map((r) => r.column_name));
  for (const c of ['id', 'workspace_id', 'created_at', 'updated_at', 'created_by', 'updated_by', 'revision', 'archived_at', 'search']) {
    assert.ok(cols.has(c), `companies.${c}`);
  }
  // no single-column FK may target another tenant table (users is the only global FK target)
  const { rows: bad } = await db.query(
    `SELECT k.conname, k.confrelid::regclass::text AS target
       FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace
      WHERE n.nspname = 'crm' AND k.contype = 'f' AND cardinality(k.conkey) = 1
        AND k.confrelid::regclass::text NOT IN ('crm.users', 'crm.permissions')`,
  );
  assert.deepEqual(bad, []);
  // C9: only memberships (membership of a global user) and global tables may reference crm.users
  const { rows: userFks } = await db.query(
    `SELECT k.conname, k.conrelid::regclass::text AS source
       FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace
      WHERE n.nspname = 'crm' AND k.contype = 'f' AND k.confrelid = 'crm.users'::regclass
        AND k.conrelid::regclass::text NOT IN ('crm.memberships', 'crm.sessions', 'crm.mfa_factors')`,
  );
  assert.deepEqual(userFks, []);
});

test('C9: user references are composite FKs to memberships (reject foreign-workspace users, accept members)', async () => {
  const w1 = await newWorkspace(db, 'C9a', { seed: true });
  const w2 = await newWorkspace(db, 'C9b', { seed: true });
  const member = await newUser(db);
  const foreign = await newUser(db);
  await newMember(db, { workspaceId: w1, userId: member });
  await newMember(db, { workspaceId: w2, userId: foreign });
  const stranger = await newUser(db); // global user with no membership anywhere
  const role = (await db.query(`SELECT id FROM crm.roles WHERE workspace_id = $1 AND key = 'ventas'`, [w1])).rows[0].id;

  const cases = {
    'invitations.invited_by': (u) =>
      db.query(`INSERT INTO crm.invitations (workspace_id, email, role_id, token_hash, expires_at, invited_by) VALUES ($1, $2, $3, $4, now() + interval '1 day', $5)`,
        [w1, `x-${randomUUID().slice(0, 6)}@test.local`, role, randomUUID(), u]),
    'companies.owner_id': (u) =>
      db.query(`INSERT INTO crm.companies (workspace_id, legal_name, owner_id) VALUES ($1, 'Co', $2)`, [w1, u]),
    'duplicate_candidates.reviewed_by': (u) =>
      db.query(`INSERT INTO crm.duplicate_candidates (workspace_id, entity_type, left_id, right_id, score, status, reviewed_by, reviewed_at) VALUES ($1, 'company', $2, $3, 50, 'dismissed', $4, now())`,
        [w1, ...[randomUUID(), randomUUID()].sort(), u]),
    'files.uploaded_by': (u) =>
      db.query(`INSERT INTO crm.files (workspace_id, storage_key, filename, uploaded_by) VALUES ($1, $2, 'f.pdf', $3)`, [w1, randomUUID(), u]),
    'export_requests.requested_by': (u) =>
      db.query(`INSERT INTO crm.export_requests (workspace_id, entity_type, requested_by) VALUES ($1, 'company', $2)`, [w1, u]),
    'export_requests.approved_by': (u) =>
      db.query(`INSERT INTO crm.export_requests (workspace_id, entity_type, status, requested_by, approved_by, decided_at) VALUES ($1, 'company', 'approved', $2, $3, now())`, [w1, member, u]),
  };
  for (const [column, insert] of Object.entries(cases)) {
    assert.equal(await sqlState(() => insert(foreign)), '23503', `${column}: member of another workspace`);
    assert.equal(await sqlState(() => insert(stranger)), '23503', `${column}: user without membership`);
    assert.equal(await sqlState(() => insert(member)), null, `${column}: member of the same workspace`);
  }
});

test('composite tenant FK rejects a company/person pair from different workspaces', async () => {
  const w1 = await newWorkspace(db, 'W1');
  const w2 = await newWorkspace(db, 'W2');
  const c1 = await company(w1);
  const p2 = await person(w2);
  assert.equal(await sqlState(() => relationship(w1, c1, p2)), '23503');
  assert.equal(await sqlState(() => relationship(w2, c1, p2)), '23503');
  const p1 = await person(w1);
  assert.equal(await sqlState(() => relationship(w1, c1, p1)), null);
});

test('a branch referenced by a relationship must belong to the same company', async () => {
  const ws = await newWorkspace(db);
  const [c1, c2] = [await company(ws), await company(ws)];
  const p = await person(ws);
  const branch2 = (await db.query(`INSERT INTO crm.branches (workspace_id, company_id, name) VALUES ($1, $2, 'Sede') RETURNING id`, [ws, c2])).rows[0].id;
  assert.equal(await sqlState(() => relationship(ws, c1, p, { branch_id: branch2 })), '23503');
  assert.equal(await sqlState(() => relationship(ws, c2, p, { branch_id: branch2 })), null);
});

test('a company cannot point at another tenant territory or merge target', async () => {
  const w1 = await newWorkspace(db);
  const w2 = await newWorkspace(db);
  const terr2 = (await db.query(`INSERT INTO crm.territories (workspace_id, kind, name) VALUES ($1, 'city', 'Bogota') RETURNING id`, [w2])).rows[0].id;
  assert.equal(await sqlState(() => company(w1, { territory_id: terr2 })), '23503');
  const c2 = await company(w2);
  assert.equal(await sqlState(() => company(w1, { merged_into_id: c2, archived_at: new Date() })), '23503');
});

test('NIT is unique per workspace among non-archived companies only', async () => {
  const w1 = await newWorkspace(db);
  const w2 = await newWorkspace(db);
  const first = await company(w1, { nit: '900123456-7' });
  assert.equal(await sqlState(() => company(w1, { nit: '900123456-7' })), '23505');
  assert.equal(await sqlState(() => company(w2, { nit: '900123456-7' })), null, 'other workspace is independent');
  assert.equal(await sqlState(() => company(w1, { nit: null })), null);
  assert.equal(await sqlState(() => company(w1, { nit: null })), null, 'NULL nit is not unique');

  await db.query('UPDATE crm.companies SET archived_at = now() WHERE id = $1', [first]);
  assert.equal(await sqlState(() => company(w1, { nit: '900123456-7' })), null, 'archived companies free the NIT');
  assert.equal(await sqlState(() => company(w1, { nit: '900123456-7' })), '23505');
});

test('company needs a name and a sane status', async () => {
  const ws = await newWorkspace(db);
  assert.equal(await sqlState(() => company(ws, { legal_name: null })), '23514');
  assert.equal(await sqlState(() => company(ws, { legal_name: null, trade_name: 'Solo comercial' })), null);
  assert.equal(await sqlState(() => company(ws, { status: 'weird' })), '23514');
  assert.equal(await sqlState(() => company(ws, { nit: ' 123 ' })), '23514');
});

test('merging requires archiving the merged company', async () => {
  const ws = await newWorkspace(db);
  const target = await company(ws);
  assert.equal(await sqlState(() => company(ws, { merged_into_id: target })), '23514');
  assert.equal(await sqlState(() => company(ws, { merged_into_id: target, archived_at: new Date() })), null);
});

test('only one primary active relationship per company', async () => {
  const ws = await newWorkspace(db);
  const c = await company(ws);
  const [p1, p2, p3] = [await person(ws), await person(ws), await person(ws)];
  const first = (await relationship(ws, c, p1, { is_primary: true })).rows[0].id;
  assert.equal(await sqlState(() => relationship(ws, c, p2, { is_primary: true })), '23505');
  assert.equal(await sqlState(() => relationship(ws, c, p2, { is_primary: false })), null);
  // another company is independent
  assert.equal(await sqlState(async () => relationship(ws, await company(ws), p1, { is_primary: true })), null);
  // ending the first relationship frees the slot
  await db.query(`UPDATE crm.relationships SET ended_on = current_date WHERE id = $1`, [first]);
  assert.equal(await sqlState(() => relationship(ws, c, p3, { is_primary: true })), null);
});

test('relationship role and period checks', async () => {
  const ws = await newWorkspace(db);
  const c = await company(ws);
  const p = await person(ws);
  assert.equal(await sqlState(() => relationship(ws, c, p, { role_kind: 'ceo' })), '23514');
  assert.equal(await sqlState(() => relationship(ws, c, p, { started_on: '2026-02-01', ended_on: '2026-01-01' })), '23514');
});

test('person_phones enforce E.164 and one primary per person', async () => {
  const ws = await newWorkspace(db);
  const p = await person(ws);
  const phone = (e164, extra = {}) =>
    db.query(`INSERT INTO crm.person_phones (workspace_id, person_id, e164, is_primary) VALUES ($1, $2, $3, $4)`, [ws, p, e164, extra.is_primary ?? false]);
  for (const bad of ['3001234567', '+57 300 123 4567', '573001234567', '+0123456789', '+57300', '+573001234567890123']) {
    assert.equal(await sqlState(() => phone(bad)), '23514', bad);
  }
  assert.equal(await sqlState(() => phone('+573001234567', { is_primary: true })), null);
  assert.equal(await sqlState(() => phone('+573001234567')), '23505', 'same number twice');
  assert.equal(await sqlState(() => phone('+14155550123', { is_primary: true })), '23505', 'second primary');
  assert.equal(await sqlState(() => phone('+14155550123')), null);
});

test('person_emails are case-insensitive, validated, and one primary per person', async () => {
  const ws = await newWorkspace(db);
  const p = await person(ws);
  const email = (e, primary = false) =>
    db.query(`INSERT INTO crm.person_emails (workspace_id, person_id, email, is_primary) VALUES ($1, $2, $3, $4)`, [ws, p, e, primary]);
  assert.equal(await sqlState(() => email('not-an-email')), '23514');
  assert.equal(await sqlState(() => email('Ana@Example.com', true)), null);
  assert.equal(await sqlState(() => email('ana@example.COM')), '23505');
  assert.equal(await sqlState(() => email('ana2@example.com', true)), '23505');
});

test('consent channel, status and dates are checked', async () => {
  const ws = await newWorkspace(db);
  const p = await person(ws);
  const consent = (f) => {
    const row = { channel: 'email', purpose: 'marketing', status: 'granted', granted_at: new Date(), ...f };
    const keys = Object.keys(row);
    return db.query(
      `INSERT INTO crm.consents (workspace_id, person_id, ${keys.join(', ')}) VALUES ($1, $2, ${keys.map((_, i) => `$${i + 3}`).join(', ')})`,
      [ws, p, ...keys.map((k) => row[k])],
    );
  };
  assert.equal(await sqlState(() => consent({ channel: 'fax' })), '23514');
  assert.equal(await sqlState(() => consent({ status: 'maybe' })), '23514');
  assert.equal(await sqlState(() => consent({ granted_at: null })), '23514', 'granted needs granted_at');
  assert.equal(await sqlState(() => consent({ status: 'revoked', granted_at: null, revoked_at: null })), '23514', 'revoked needs revoked_at');
  assert.equal(await sqlState(() => consent({ status: 'revoked', granted_at: '2026-02-01', revoked_at: '2026-01-01' })), '23514');
  assert.equal(await sqlState(() => consent({})), null);
  assert.equal(await sqlState(() => consent({})), '23505', 'one current row per person/channel/purpose');
  assert.equal(await sqlState(() => consent({ channel: 'whatsapp', status: 'restricted', granted_at: null })), null);
});

test('duplicate candidates keep a canonical pair order and a valid score', async () => {
  const ws = await newWorkspace(db);
  const [a, b] = [randomUUID(), randomUUID()].sort();
  const dup = (l, r, score = 90) =>
    db.query(`INSERT INTO crm.duplicate_candidates (workspace_id, entity_type, left_id, right_id, score) VALUES ($1, 'company', $2, $3, $4)`, [ws, l, r, score]);
  assert.equal(await sqlState(() => dup(b, a)), '23514', 'reversed pair');
  assert.equal(await sqlState(() => dup(a, a)), '23514');
  assert.equal(await sqlState(() => dup(a, b, 101)), '23514');
  assert.equal(await sqlState(() => dup(a, b)), null);
  assert.equal(await sqlState(() => dup(a, b)), '23505');
});

test('tags are unique case-insensitively and taggings are unique per entity', async () => {
  const ws = await newWorkspace(db);
  const tag = (await db.query(`INSERT INTO crm.tags (workspace_id, name, color) VALUES ($1, 'VIP', '#FF0000') RETURNING id`, [ws])).rows[0].id;
  assert.equal(await sqlState(() => db.query(`INSERT INTO crm.tags (workspace_id, name) VALUES ($1, 'vip')`, [ws])), '23505');
  assert.equal(await sqlState(() => db.query(`INSERT INTO crm.tags (workspace_id, name, color) VALUES ($1, 'Bad', 'red')`, [ws])), '23514');
  const entity = await company(ws);
  const tagIt = () => db.query(`INSERT INTO crm.taggings (workspace_id, tag_id, entity_type, entity_id) VALUES ($1, $2, 'company', $3)`, [ws, tag, entity]);
  assert.equal(await sqlState(tagIt), null);
  assert.equal(await sqlState(tagIt), '23505');
});

test('files and exports: checksum format, size and decision checks', async () => {
  const ws = await newWorkspace(db);
  const user = await newUser(db);
  await newMember(db, { workspaceId: ws, userId: user });
  const file = (f) =>
    db.query(`INSERT INTO crm.files (workspace_id, storage_key, filename, size_bytes, sha256) VALUES ($1, $2, 'a.pdf', $3, $4)`, [ws, f.key ?? randomUUID(), f.size ?? 10, f.sha ?? null]);
  assert.equal(await sqlState(() => file({ size: -1 })), '23514');
  assert.equal(await sqlState(() => file({ sha: 'xyz' })), '23514');
  assert.equal(await sqlState(() => file({ sha: 'a'.repeat(64) })), null);
  assert.equal(await sqlState(() => file({ key: 'same' })), null);
  assert.equal(await sqlState(() => file({ key: 'same' })), '23505');

  const exp = (status, approvedBy = null, decidedAt = null) =>
    db.query(
      `INSERT INTO crm.export_requests (workspace_id, entity_type, status, requested_by, approved_by, decided_at) VALUES ($1, 'company', $2, $3, $4, $5)`,
      [ws, status, user, approvedBy, decidedAt],
    );
  assert.equal(await sqlState(() => exp('requested')), null);
  assert.equal(await sqlState(() => exp('approved')), '23514');
  assert.equal(await sqlState(() => exp('approved', user, new Date())), null);
  assert.equal(await sqlState(() => exp('bogus')), '23514');
});

test('search column finds a company by name, trade name and NIT; trigram finds near names', async () => {
  const ws = await newWorkspace(db);
  const target = await company(ws, { legal_name: 'Distribuciones Andina SAS', trade_name: 'Andina Foods', nit: '800555111-2', city: 'Medellin' });
  await company(ws, { legal_name: 'Otra Empresa Ltda' });
  const find = async (q) =>
    (await db.query(`SELECT id FROM crm.companies WHERE workspace_id = $1 AND search @@ plainto_tsquery('simple', $2)`, [ws, q])).rows.map((r) => r.id);
  assert.deepEqual(await find('andina'), [target]);
  assert.deepEqual(await find('foods'), [target]);
  assert.deepEqual(await find('800555111-2'), [target]);
  assert.deepEqual(await find('medellin'), [target]);
  assert.deepEqual(await find('inexistente'), []);

  const near = await db.query(`SELECT id FROM crm.companies WHERE workspace_id = $1 AND legal_name % 'Distribuciones Andina SA'`, [ws]);
  assert.deepEqual(near.rows.map((r) => r.id), [target]);

  const p = await person(ws, 'María Fernanda López');
  const hit = await db.query(`SELECT id FROM crm.people WHERE workspace_id = $1 AND search @@ plainto_tsquery('simple', 'fernanda')`, [ws]);
  assert.deepEqual(hit.rows.map((r) => r.id), [p]);
});

test('webhook_deliveries are idempotent per (integration, event_id)', async () => {
  const ws = await newWorkspace(db);
  const i1 = await integration(ws, 'whatsapp');
  const i2 = await integration(ws, 'gmail');
  const delivery = (integrationId, eventId) =>
    db.query(`INSERT INTO crm.webhook_deliveries (workspace_id, integration_id, event_id, event_type) VALUES ($1, $2, $3, 'message.received')`, [ws, integrationId, eventId]);
  assert.equal(await sqlState(() => delivery(i1, 'evt-1')), null);
  assert.equal(await sqlState(() => delivery(i1, 'evt-1')), '23505');
  assert.equal(await sqlState(() => delivery(i2, 'evt-1')), null, 'same event id on another integration');
  const upsert = await db.query(
    `INSERT INTO crm.webhook_deliveries (workspace_id, integration_id, event_id, event_type) VALUES ($1, $2, 'evt-1', 'x')
     ON CONFLICT (workspace_id, integration_id, event_id) DO NOTHING RETURNING id`,
    [ws, i1],
  );
  assert.equal(upsert.rows.length, 0);
  assert.equal(await sqlState(() => db.query(`UPDATE crm.webhook_deliveries SET status = 'processed' WHERE integration_id = $1`, [i1])), '23514', 'processed needs processed_at');
});

test('webhook_deliveries cannot reference another tenant integration', async () => {
  const w1 = await newWorkspace(db);
  const w2 = await newWorkspace(db);
  const foreign = await integration(w2);
  const code = await sqlState(() =>
    db.query(`INSERT INTO crm.webhook_deliveries (workspace_id, integration_id, event_id, event_type) VALUES ($1, $2, 'e', 't')`, [w1, foreign]),
  );
  assert.equal(code, '23503');
});

test('webhooks: outbound needs an https url', async () => {
  const ws = await newWorkspace(db);
  const i = await integration(ws, 'custom');
  const hook = (direction, url) =>
    db.query(`INSERT INTO crm.webhooks (workspace_id, integration_id, direction, url) VALUES ($1, $2, $3, $4)`, [ws, i, direction, url]);
  assert.equal(await sqlState(() => hook('outbound', null)), '23514');
  assert.equal(await sqlState(() => hook('outbound', 'ftp://x')), '23514');
  assert.equal(await sqlState(() => hook('outbound', 'https://example.com/hook')), null);
  assert.equal(await sqlState(() => hook('inbound', null)), null);
  assert.equal(await sqlState(() => hook('sideways', null)), '23514');
});

test('external_mappings: unique per integration and entity type in both directions', async () => {
  const ws = await newWorkspace(db);
  const i1 = await integration(ws, 'besto');
  const i2 = await integration(ws, 'custom');
  const [e1, e2] = [randomUUID(), randomUUID()];
  const map = (integrationId, type, entityId, externalId) =>
    db.query(`INSERT INTO crm.external_mappings (workspace_id, integration_id, entity_type, entity_id, external_id) VALUES ($1, $2, $3, $4, $5)`, [ws, integrationId, type, entityId, externalId]);
  assert.equal(await sqlState(() => map(i1, 'company', e1, 'ext-1')), null);
  assert.equal(await sqlState(() => map(i1, 'company', e2, 'ext-1')), '23505', 'same external id, different entity');
  assert.equal(await sqlState(() => map(i1, 'company', e1, 'ext-2')), '23505', 'same entity, different external id');
  assert.equal(await sqlState(() => map(i1, 'person', e2, 'ext-1')), null, 'other entity type');
  assert.equal(await sqlState(() => map(i2, 'company', e1, 'ext-1')), null, 'other integration');
});

test('integrations: kind and status checks, name unique among active', async () => {
  const ws = await newWorkspace(db);
  const make = (kind, name, status = 'pending') =>
    db.query(`INSERT INTO crm.integrations (workspace_id, kind, name, status) VALUES ($1, $2, $3, $4)`, [ws, kind, name, status]);
  assert.equal(await sqlState(() => make('slack', 'x')), '23514');
  assert.equal(await sqlState(() => make('openai', 'x', 'bogus')), '23514');
  assert.equal(await sqlState(() => make('openai', 'main')), null);
  assert.equal(await sqlState(() => make('openai', 'main')), '23505');
});

test('territories form a tenant-scoped hierarchy with unique codes per kind', async () => {
  const ws = await newWorkspace(db);
  const terr = (kind, name, code = null, parent = null) =>
    db.query(`INSERT INTO crm.territories (workspace_id, kind, name, code, parent_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [ws, kind, name, code, parent]);
  const dept = (await terr('department', 'Antioquia', '05')).rows[0].id;
  assert.equal(await sqlState(() => terr('city', 'Medellin', '05001', dept)), null);
  assert.equal(await sqlState(() => terr('department', 'Otro', '05')), '23505');
  assert.equal(await sqlState(() => terr('planet', 'Mars')), '23514');
});

test('archived rows keep existing: companies carry archived_at and are never required to be deleted', async () => {
  const ws = await newWorkspace(db);
  const c = await company(ws, { nit: '700' });
  await db.query('UPDATE crm.companies SET archived_at = now() WHERE id = $1', [c]);
  const { rows } = await db.query('SELECT archived_at FROM crm.companies WHERE id = $1', [c]);
  assert.ok(rows[0].archived_at);
});

test('all crm migrations apply together from an empty database', async () => {
  const full = await createDb();
  try {
    const { rows } = await full.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'crm'`);
    assert.ok(rows[0].n >= 34);
  } finally {
    await full.close();
  }
});
