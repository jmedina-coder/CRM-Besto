import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDb, newWorkspace, newMember, newUser, sqlState } from './helpers.mjs';

let db;

before(async () => {
  db = await createDb({ only: ['core', 'catalog', 'sales', 'execution'] });
});
after(async () => {
  await db?.close();
});

const insert = async (table, row) => {
  const keys = Object.keys(row);
  const { rows } = await db.query(
    `INSERT INTO crm.${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    keys.map((k) => row[k]),
  );
  return rows[0].id;
};
const uid = () => randomUUID().slice(0, 8);

// A workspace with one member, a company, a person, a lead and a deal.
async function tenant(name = 'Exec') {
  const ws = await newWorkspace(db, name, { seed: true });
  const user = await newUser(db);
  await newMember(db, { workspaceId: ws, userId: user });
  const company = await insert('companies', { workspace_id: ws, legal_name: `Empresa ${uid()} SAS` });
  const person = await insert('people', { workspace_id: ws, full_name: `Persona ${uid()}` });
  const lead = await insert('leads', { workspace_id: ws, person_id: person, next_action: 'Llamar' });
  const pipeline = await insert('pipelines', { workspace_id: ws, name: 'Ventas' });
  const stage = await insert('pipeline_stages', { workspace_id: ws, pipeline_id: pipeline, name: 'Nuevo', position: 0 });
  const deal = await insert('deals', { workspace_id: ws, title: 'Trato', pipeline_id: pipeline, stage_id: stage, company_id: company });
  return { ws, user, company, person, lead, deal };
}

const links = (t) => ({ company_id: t.company, person_id: t.person, lead_id: t.lead, deal_id: t.deal });
const task = (t, f = {}) => insert('tasks', { workspace_id: t.ws, title: 'Llamar al cliente', ...f });
const activity = (t, f = {}) => insert('activities', { workspace_id: t.ws, kind: 'call', ...f });
const note = (t, f = {}) => insert('notes', { workspace_id: t.ws, body: 'Nota interna', ...f });
const meeting = (t, f = {}) =>
  insert('meetings', { workspace_id: t.ws, title: 'Demo', starts_at: '2026-05-01T15:00:00Z', ends_at: '2026-05-01T16:00:00Z', ...f });
const field = (t, f = {}) =>
  insert('custom_fields', { workspace_id: t.ws, entity_type: 'company', key: `campo_${uid()}`, label: 'Campo', data_type: 'text', ...f });
const value = (t, fieldId, entityId, f = {}) =>
  insert('field_values', { workspace_id: t.ws, field_id: fieldId, entity_type: 'company', entity_id: entityId, ...f });
const view = (t, f = {}) =>
  insert('saved_views', { workspace_id: t.ws, entity_type: 'lead', name: `Vista ${uid()}`, owner_id: t.user, ...f });

const MY_TABLES = [
  'products', 'plans', 'offers', 'price_versions', 'commission_rules',
  'lead_sources', 'loss_reasons', 'scoring_rules', 'leads', 'lead_scores', 'pipelines', 'pipeline_stages',
  'deals', 'deal_stage_history', 'deal_items', 'proposals', 'proposal_items', 'proposal_approvals',
  'tasks', 'activities', 'notes', 'meetings', 'meeting_attendees', 'notifications',
  'custom_fields', 'field_values', 'saved_views',
];

test('execution and personalization tables exist with a PRD comment', async () => {
  const expected = [
    'tasks', 'activities', 'notes', 'meetings', 'meeting_attendees', 'notifications',
    'custom_fields', 'field_values', 'saved_views',
  ];
  for (const t of expected) {
    const { rows } = await db.query(`SELECT obj_description(to_regclass($1), 'pg_class') AS c`, [`crm.${t}`]);
    assert.match(rows[0].c ?? '', /^PRD: /, `crm.${t}`);
  }
});

test('catalog over pg_constraint: no FK targets crm.users and every tenant FK is composite starting with workspace_id', async () => {
  const qualified = MY_TABLES.map((t) => `crm.${t}`);
  const { rows } = await db.query(
    `SELECT k.conname,
            k.conrelid::regclass::text AS source,
            k.confrelid::regclass::text AS target,
            a.attname AS first_col,
            fa.attname AS first_ref_col,
            cardinality(k.conkey) AS width,
            EXISTS (SELECT 1 FROM pg_attribute w WHERE w.attrelid = k.confrelid AND w.attname = 'workspace_id' AND NOT w.attisdropped) AS target_is_tenant
       FROM pg_constraint k
       JOIN pg_attribute a  ON a.attrelid = k.conrelid  AND a.attnum = k.conkey[1]
       JOIN pg_attribute fa ON fa.attrelid = k.confrelid AND fa.attnum = k.confkey[1]
      WHERE k.contype = 'f'`,
  );
  const mine = rows.filter((r) => qualified.includes(r.source));
  assert.ok(mine.length > 60, `expected many FKs on the new tables, got ${mine.length}`);
  assert.deepEqual(mine.filter((r) => r.target === 'crm.users').map((r) => r.conname), [], 'C9: nothing points straight at crm.users');
  const offenders = mine.filter(
    (r) => r.target_is_tenant && !(r.width >= 2 && r.first_col === 'workspace_id' && r.first_ref_col === 'workspace_id'),
  );
  assert.deepEqual(offenders.map((r) => r.conname), [], 'every tenant FK must be composite starting with workspace_id');
  // the new tables only reference tenant tables (no global target needed)
  assert.deepEqual(mine.filter((r) => !r.target_is_tenant).map((r) => r.conname), []);
});

test('every FK of the new tables is backed by an index that starts with the FK columns', async () => {
  const qualified = MY_TABLES.map((t) => `crm.${t}`);
  const { rows } = await db.query(
    `SELECT k.conname, k.conrelid::regclass::text AS source, k.conkey::int2[] AS cols,
            (SELECT array_agg(i.indkey::text) FROM pg_index i WHERE i.indrelid = k.conrelid) AS idx
       FROM pg_constraint k WHERE k.contype = 'f'`,
  );
  const missing = rows
    .filter((r) => qualified.includes(r.source))
    .filter((r) => {
      const want = r.cols.map(Number);
      return !(r.idx ?? []).some((s) => {
        const have = s.split(' ').map(Number).slice(0, want.length);
        return have.length === want.length && have.every((n, i) => n === want[i]);
      });
    })
    .map((r) => `${r.source}.${r.conname}`);
  assert.deepEqual(missing, []);
});

test('every new table has a primary key, UNIQUE (workspace_id, id) and a PRD comment', async () => {
  for (const t of MY_TABLES) {
    const { rows } = await db.query(
      `SELECT
         (SELECT count(*)::int FROM pg_constraint WHERE conrelid = to_regclass($1) AND contype = 'p') AS pk,
         (SELECT count(*)::int FROM pg_constraint k WHERE k.conrelid = to_regclass($1) AND k.contype = 'u'
            AND (SELECT array_agg(a.attname::text ORDER BY x.n) FROM unnest(k.conkey) WITH ORDINALITY x(attnum, n)
                   JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = x.attnum) = ARRAY['workspace_id', 'id']) AS ws_id,
         obj_description(to_regclass($1), 'pg_class') AS comment`,
      [`crm.${t}`],
    );
    assert.equal(rows[0].pk, 1, `${t} primary key`);
    assert.equal(rows[0].ws_id, 1, `${t} UNIQUE (workspace_id, id)`);
    assert.match(rows[0].comment ?? '', /^PRD: /, `${t} comment`);
  }
});

test('tasks: status, priority, completion stamp, optional links and tenant-safe assignee', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => task(t)), null, 'a task needs no links');
  assert.equal(await sqlState(() => task(t, { ...links(t), assignee_id: t.user })), null);
  assert.equal(await sqlState(() => task(t, { status: 'done' })), '23514', 'done needs completed_at');
  assert.equal(await sqlState(() => task(t, { status: 'done', completed_at: new Date() })), null);
  assert.equal(await sqlState(() => task(t, { status: 'later' })), '23514');
  assert.equal(await sqlState(() => task(t, { priority: 'urgent' })), '23514');
  assert.equal(await sqlState(() => task(t, { title: ' ' })), '23514');
  assert.equal(await sqlState(() => task(t, { assignee_id: other.user })), '23503', 'C9');
  for (const col of ['company_id', 'person_id', 'lead_id', 'deal_id']) {
    assert.equal(await sqlState(() => task(t, { [col]: links(other)[col] })), '23503', `${col} of another tenant`);
  }
});

test('PE-07: activities need at least one of company, person, lead or deal', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => activity(t)), '23514', 'no link');
  for (const [col, id] of Object.entries(links(t))) {
    assert.equal(await sqlState(() => activity(t, { [col]: id })), null, col);
  }
  assert.equal(await sqlState(() => activity(t, links(t))), null, 'all four links');
  assert.equal(await sqlState(() => activity(t, { person_id: t.person, kind: 'fax' })), '23514');
  assert.equal(await sqlState(() => activity(t, { person_id: t.person, direction: 'sideways' })), '23514');
  assert.equal(await sqlState(() => activity(t, { person_id: t.person, direction: 'inbound', kind: 'whatsapp' })), null);
  assert.equal(await sqlState(() => activity(t, { person_id: t.person, actor_id: t.user })), null);
  assert.equal(await sqlState(() => activity(t, { person_id: t.person, actor_id: other.user })), '23503', 'C9');
  assert.equal(await sqlState(() => activity(t, { person_id: other.person })), '23503');
  assert.equal(await sqlState(() => activity(t, { deal_id: other.deal })), '23503');
  for (const kind of ['call', 'email', 'whatsapp', 'sms', 'meeting', 'note', 'stage_change', 'system']) {
    assert.equal(await sqlState(() => activity(t, { company_id: t.company, kind })), null, kind);
  }
});

test('notes need a body and at least one subject; archived instead of deleted', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => note(t)), '23514', 'no link');
  assert.equal(await sqlState(() => note(t, { lead_id: t.lead })), null);
  assert.equal(await sqlState(() => note(t, { deal_id: t.deal, body: '  ' })), '23514');
  assert.equal(await sqlState(() => note(t, { company_id: t.company, pinned: true, author_id: t.user })), null);
  assert.equal(await sqlState(() => note(t, { company_id: t.company, author_id: other.user })), '23503', 'C9');
  assert.equal(await sqlState(() => note(t, { company_id: other.company })), '23503');
  const n = await note(t, { person_id: t.person });
  await db.query('UPDATE crm.notes SET archived_at = now() WHERE id = $1', [n]);
  const { rows } = await db.query('SELECT archived_at FROM crm.notes WHERE id = $1', [n]);
  assert.ok(rows[0].archived_at);
});

test('CM-04: meetings end after they start; links and organizer stay in the tenant', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => meeting(t)), null);
  assert.equal(await sqlState(() => meeting(t, { ends_at: '2026-05-01T15:00:00Z' })), '23514', 'zero length');
  assert.equal(await sqlState(() => meeting(t, { ends_at: '2026-05-01T14:00:00Z' })), '23514', 'ends before it starts');
  assert.equal(await sqlState(() => meeting(t, { ...links(t), organizer_id: t.user, kind: 'demo', online_url: 'https://meet.example.com/x' })), null);
  assert.equal(await sqlState(() => meeting(t, { online_url: 'javascript:alert(1)' })), '23514');
  assert.equal(await sqlState(() => meeting(t, { kind: 'party' })), '23514');
  assert.equal(await sqlState(() => meeting(t, { status: 'postponed' })), '23514');
  assert.equal(await sqlState(() => meeting(t, { organizer_id: other.user })), '23503', 'C9');
  assert.equal(await sqlState(() => meeting(t, { company_id: other.company })), '23503');
  for (const status of ['scheduled', 'done', 'cancelled', 'no_show']) {
    assert.equal(await sqlState(() => meeting(t, { status })), null, status);
  }
});

test('meeting attendees: member, person or email; one row per member/person; follow their meeting', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const m = await meeting(t);
  const attendee = (f = {}) => insert('meeting_attendees', { workspace_id: t.ws, meeting_id: m, ...f });
  assert.equal(await sqlState(() => attendee()), '23514', 'nobody');
  assert.equal(await sqlState(() => attendee({ user_id: t.user })), null);
  assert.equal(await sqlState(() => attendee({ user_id: t.user })), '23505', 'same member twice');
  assert.equal(await sqlState(() => attendee({ person_id: t.person, response: 'accepted' })), null);
  assert.equal(await sqlState(() => attendee({ person_id: t.person })), '23505');
  assert.equal(await sqlState(() => attendee({ email: 'invitado@example.com' })), null);
  assert.equal(await sqlState(() => attendee({ email: 'not-an-email' })), '23514');
  assert.equal(await sqlState(() => attendee({ email: 'x@example.com', response: 'maybe' })), '23514');
  assert.equal(await sqlState(() => attendee({ user_id: other.user })), '23503', 'C9');
  assert.equal(await sqlState(() => attendee({ person_id: other.person })), '23503');
  assert.equal(await sqlState(() => insert('meeting_attendees', { workspace_id: other.ws, meeting_id: m, email: 'a@b.co' })), '23503');
  await db.query('DELETE FROM crm.meetings WHERE id = $1', [m]);
  const { rows } = await db.query('SELECT count(*)::int AS n FROM crm.meeting_attendees WHERE meeting_id = $1', [m]);
  assert.equal(rows[0].n, 0, 'attendees are removed with their meeting');
});

test('CM-11: notifications belong to a workspace member', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const stranger = await newUser(db);
  const notify = (userId, f = {}) =>
    insert('notifications', { workspace_id: t.ws, user_id: userId, kind: 'task.due', title: 'Tarea vence hoy', ...f });
  assert.equal(await sqlState(() => notify(t.user, { link: JSON.stringify({ entity: 'task' }) })), null);
  assert.equal(await sqlState(() => notify(other.user)), '23503');
  assert.equal(await sqlState(() => notify(stranger)), '23503');
  assert.equal(await sqlState(() => notify(t.user, { title: ' ' })), '23514');
  assert.equal(await sqlState(() => notify(t.user, { kind: '' })), '23514');
});

test('DD-01: custom_fields accept exactly the 18 data types and 8 entity types', async () => {
  const t = await tenant();
  const types = [
    'text', 'number', 'currency', 'date', 'datetime', 'select', 'multiselect', 'status', 'boolean',
    'user', 'url', 'email', 'phone', 'location', 'file', 'relation', 'formula', 'score',
  ];
  assert.equal(types.length, 18);
  for (const data_type of types) {
    assert.equal(await sqlState(() => field(t, { data_type })), null, data_type);
  }
  for (const bad of ['richtext', 'int', 'TEXT', 'json', '']) {
    assert.equal(await sqlState(() => field(t, { data_type: bad })), '23514', `data_type ${bad}`);
  }
  // the constraint lists exactly those 18 types, no more
  const { rows } = await db.query(
    `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'custom_fields_data_type_check'`,
  );
  const listed = [...rows[0].def.matchAll(/'([a-z]+)'::text/g)].map((m) => m[1]).sort();
  assert.deepEqual(listed, [...types].sort());

  const entities = ['company', 'person', 'lead', 'deal', 'product', 'task', 'customer', 'campaign'];
  for (const entity_type of entities) {
    assert.equal(await sqlState(() => field(t, { entity_type })), null, entity_type);
  }
  assert.equal(await sqlState(() => field(t, { entity_type: 'invoice' })), '23514');
});

test('custom_fields: key format, unique per (workspace, entity type, key), options shape', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => field(t, { key: 'nivel_riesgo' })), null);
  assert.equal(await sqlState(() => field(t, { key: 'nivel_riesgo' })), '23505');
  assert.equal(await sqlState(() => field(t, { key: 'nivel_riesgo', entity_type: 'person' })), null, 'same key on another entity');
  assert.equal(await sqlState(() => field(other, { key: 'nivel_riesgo' })), null, 'same key in another workspace');
  for (const key of ['Nivel', '1abc', 'with space', 'con-guion', '']) {
    assert.equal(await sqlState(() => field(t, { key })), '23514', `key ${JSON.stringify(key)}`);
  }
  assert.equal(await sqlState(() => field(t, { label: ' ' })), '23514');
  assert.equal(await sqlState(() => field(t, { data_type: 'select', options: JSON.stringify([{ value: 'a', label: 'A' }]) })), null);
  assert.equal(await sqlState(() => field(t, { options: JSON.stringify('scalar') })), '23514');
});

test('DD-02: field_values hold at most one typed value and one value per field and entity', async () => {
  const t = await tenant();
  const f = await field(t, { data_type: 'text' });
  const e1 = randomUUID();
  const e2 = randomUUID();
  assert.equal(await sqlState(() => value(t, f, e1, { value_text: 'hola' })), null);
  assert.equal(await sqlState(() => value(t, f, e1, { value_text: 'otra' })), '23505', 'one value per field and entity');
  assert.equal(await sqlState(() => value(t, f, e2, { value_text: 'a', value_number: 1 })), '23514', 'two value columns');
  assert.equal(await sqlState(() => value(t, f, e2, { value_bool: true, value_date: '2026-01-01' })), '23514');
  assert.equal(await sqlState(() => value(t, f, e2, { value_ts: new Date(), value_json: JSON.stringify({ a: 1 }) })), '23514');
  assert.equal(await sqlState(() => value(t, f, e2, {})), null, 'a cleared value (no column set)');

  const typed = [
    ['value_number', 42.5],
    ['value_bool', false],
    ['value_date', '2026-04-01'],
    ['value_ts', '2026-04-01T12:00:00Z'],
    ['value_json', JSON.stringify({ lat: 6.2, lng: -75.5 })],
  ];
  for (const [col, v] of typed) {
    assert.equal(await sqlState(() => value(t, f, randomUUID(), { [col]: v })), null, col);
  }
  // a currency value keeps its code next to the amount; the code alone is meaningless
  assert.equal(await sqlState(() => value(t, f, randomUUID(), { value_number: 1500, value_currency: 'COP' })), null);
  assert.equal(await sqlState(() => value(t, f, randomUUID(), { value_currency: 'COP' })), '23514');
  assert.equal(await sqlState(() => value(t, f, randomUUID(), { value_number: 1, value_currency: 'cop' })), '23514');
});

test('field_values must target the entity type of their field and stay in the tenant', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const f = await field(t, { entity_type: 'company' });
  const foreignField = await field(other, { entity_type: 'company' });
  assert.equal(
    await sqlState(() => insert('field_values', { workspace_id: t.ws, field_id: f, entity_type: 'person', entity_id: randomUUID(), value_text: 'x' })),
    '23503',
    'value for a person on a company field',
  );
  assert.equal(await sqlState(() => value(t, foreignField, randomUUID(), { value_text: 'x' })), '23503', 'field of another workspace');
  assert.equal(await sqlState(() => value(t, f, t.company, { value_text: 'x' })), null);
});

test('DD-18: archiving a field keeps its values; a field with values cannot be deleted', async () => {
  const t = await tenant();
  const f = await field(t, { data_type: 'number' });
  await value(t, f, t.company, { value_number: 7 });
  await db.query('UPDATE crm.custom_fields SET archived_at = now() WHERE id = $1', [f]);
  const { rows } = await db.query('SELECT value_number FROM crm.field_values WHERE field_id = $1', [f]);
  assert.equal(Number(rows[0].value_number), 7);
  assert.ok(['23001', '23503'].includes(await sqlState(() => db.query('DELETE FROM crm.custom_fields WHERE id = $1', [f]))));
  // a field without values can still be removed
  const unused = await field(t);
  assert.equal(await sqlState(() => db.query('DELETE FROM crm.custom_fields WHERE id = $1', [unused])), null);
});

test('DD-08/DD-09: saved views are private or shared, and shared roles must belong to the workspace', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const role = (await db.query(`SELECT id FROM crm.roles WHERE workspace_id = $1 AND key = 'ventas'`, [t.ws])).rows[0].id;
  const foreignRole = (await db.query(`SELECT id FROM crm.roles WHERE workspace_id = $1 AND key = 'ventas'`, [other.ws])).rows[0].id;

  assert.equal(await sqlState(() => view(t)), null, 'private by default');
  assert.equal(await sqlState(() => view(t, { visibility: 'shared' })), null, 'shared with the whole workspace');
  assert.equal(await sqlState(() => view(t, { visibility: 'shared', shared_role_ids: [role] })), null, 'shared with a role');
  assert.equal(await sqlState(() => view(t, { visibility: 'private', shared_role_ids: [role] })), '23514', 'private cannot list roles');
  assert.equal(await sqlState(() => view(t, { visibility: 'shared', shared_role_ids: [foreignRole] })), '23503', 'role of another workspace');
  assert.equal(await sqlState(() => view(t, { visibility: 'shared', shared_role_ids: [role, randomUUID()] })), '23503', 'unknown role');
  assert.equal(await sqlState(() => view(t, { visibility: 'public' })), '23514');
  assert.equal(await sqlState(() => view(t, { owner_id: other.user })), '23503', 'C9: owner');
  assert.equal(await sqlState(() => view(t, { entity_type: 'Lead' })), '23514');
  assert.equal(await sqlState(() => view(t, { name: ' ' })), '23514');
  // widening a private view later is allowed; narrowing it back requires clearing the roles
  const v = await view(t, { visibility: 'shared', shared_role_ids: [role] });
  assert.equal(await sqlState(() => db.query(`UPDATE crm.saved_views SET visibility = 'private' WHERE id = $1`, [v])), '23514');
  assert.equal(
    await sqlState(() => db.query(`UPDATE crm.saved_views SET visibility = 'private', shared_role_ids = '{}' WHERE id = $1`, [v])),
    null,
  );
});

test('saved views: one default and one name per owner and entity among active views', async () => {
  const t = await tenant();
  const second = await newUser(db);
  await newMember(db, { workspaceId: t.ws, userId: second });
  assert.equal(await sqlState(() => view(t, { name: 'Calientes', is_default: true })), null);
  assert.equal(await sqlState(() => view(t, { is_default: true })), '23505', 'second default for the same owner and entity');
  assert.equal(await sqlState(() => view(t, { is_default: true, entity_type: 'deal' })), null, 'other entity');
  assert.equal(await sqlState(() => view(t, { is_default: true, owner_id: second })), null, 'other owner');
  assert.equal(await sqlState(() => view(t, { name: 'calientes' })), '23505', 'name unique case-insensitively');
  await db.query(`UPDATE crm.saved_views SET archived_at = now() WHERE workspace_id = $1 AND name = 'Calientes'`, [t.ws]);
  assert.equal(await sqlState(() => view(t, { name: 'Calientes', is_default: true })), null, 'archiving frees the slot');
});

test('all crm migrations (including these) apply together from an empty database', async () => {
  const full = await createDb();
  try {
    const { rows } = await full.query(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'crm' AND table_name = ANY($1)`,
      [MY_TABLES],
    );
    assert.equal(rows[0].n, MY_TABLES.length);
  } finally {
    await full.close();
  }
});
