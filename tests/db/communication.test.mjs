import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDb, newWorkspace, newMember, newUser, sqlState } from './helpers.mjs';

let db;

before(async () => {
  db = await createDb({ only: ['core', 'integrations', 'catalog', 'sales', 'communication'] });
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

// A workspace with one member, a company, a person, a lead, a deal and a WhatsApp integration.
async function tenant(name = 'Comms') {
  const ws = await newWorkspace(db, name, { seed: true });
  const user = await newUser(db);
  await newMember(db, { workspaceId: ws, userId: user });
  const company = await insert('companies', { workspace_id: ws, legal_name: `Empresa ${uid()} SAS` });
  const person = await insert('people', { workspace_id: ws, full_name: `Persona ${uid()}` });
  const lead = await insert('leads', { workspace_id: ws, person_id: person, next_action: 'Llamar' });
  const pipeline = await insert('pipelines', { workspace_id: ws, name: 'Ventas' });
  const stage = await insert('pipeline_stages', { workspace_id: ws, pipeline_id: pipeline, name: 'Nuevo', position: 0 });
  const deal = await insert('deals', { workspace_id: ws, title: 'Trato', pipeline_id: pipeline, stage_id: stage, company_id: company });
  const integration = await insert('integrations', { workspace_id: ws, kind: 'whatsapp', name: `WA ${uid()}` });
  return { ws, user, company, person, lead, deal, integration };
}

const conversation = (t, f = {}) => insert('conversations', { workspace_id: t.ws, channel: 'whatsapp', ...f });
const message = (t, conversationId, f = {}) =>
  insert('messages', { workspace_id: t.ws, conversation_id: conversationId, direction: 'inbound', body: 'Hola', ...f });
const template = (t, f = {}) =>
  insert('message_templates', { workspace_id: t.ws, channel: 'whatsapp', name: `Plantilla ${uid()}`, body: 'Hola {{nombre}}', ...f });

const MY_TABLES = ['conversations', 'messages', 'message_templates', 'frequency_limits'];

test('communication tables exist with a PRD comment', async () => {
  for (const t of MY_TABLES) {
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
  assert.ok(mine.length >= 9, `expected FKs on the new tables, got ${mine.length}`);
  assert.deepEqual(mine.filter((r) => r.target === 'crm.users').map((r) => r.conname), [], 'C9: nothing points straight at crm.users');
  const offenders = mine.filter(
    (r) => r.target_is_tenant && !(r.width >= 2 && r.first_col === 'workspace_id' && r.first_ref_col === 'workspace_id'),
  );
  assert.deepEqual(offenders.map((r) => r.conname), [], 'every tenant FK must be composite starting with workspace_id');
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

test('CM-01: conversations enumerations and tenant-safe links (C9 assignee)', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => conversation(t)), null);
  for (const channel of ['whatsapp', 'email', 'sms', 'call', 'internal']) {
    assert.equal(await sqlState(() => conversation(t, { channel })), null, channel);
  }
  assert.equal(await sqlState(() => conversation(t, { channel: 'telegram' })), '23514');
  assert.equal(await sqlState(() => conversation(t, { status: 'archived' })), '23514');
  for (const status of ['open', 'pending', 'closed', 'snoozed']) {
    assert.equal(await sqlState(() => conversation(t, { status })), null, status);
  }
  assert.equal(await sqlState(() => conversation(t, { external_thread_id: '  ' })), '23514');

  assert.equal(await sqlState(() => conversation(t, { person_id: t.person, company_id: t.company, lead_id: t.lead, deal_id: t.deal })), null);
  assert.equal(await sqlState(() => conversation(t, { person_id: other.person })), '23503');
  assert.equal(await sqlState(() => conversation(t, { company_id: other.company })), '23503');
  assert.equal(await sqlState(() => conversation(t, { lead_id: other.lead })), '23503');
  assert.equal(await sqlState(() => conversation(t, { deal_id: other.deal })), '23503');
  assert.equal(await sqlState(() => conversation(t, { integration_id: other.integration })), '23503');
  assert.equal(await sqlState(() => conversation(t, { integration_id: t.integration })), null);
  assert.equal(await sqlState(() => conversation(t, { assignee_id: t.user })), null);
  assert.equal(await sqlState(() => conversation(t, { assignee_id: other.user })), '23503', 'C9: member of another workspace');
  assert.equal(await sqlState(async () => conversation(t, { assignee_id: await newUser(db) })), '23503', 'C9: not a member at all');
});

test('CM-09: one conversation per (integration, external_thread_id) when both are set', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const thread = (f = {}) => conversation(t, { integration_id: t.integration, external_thread_id: 'wa-123', ...f });
  assert.equal(await sqlState(() => thread()), null);
  assert.equal(await sqlState(() => thread()), '23505', 'redelivery of the same thread');
  assert.equal(await sqlState(() => thread({ external_thread_id: 'wa-124' })), null);
  const second = await insert('integrations', { workspace_id: t.ws, kind: 'gmail', name: `Gmail ${uid()}` });
  assert.equal(await sqlState(() => thread({ integration_id: second })), null, 'same thread id on another integration');
  // the same external id in another workspace is another thread
  assert.equal(
    await sqlState(() => conversation(other, { integration_id: other.integration, external_thread_id: 'wa-123' })),
    null,
  );
  // threads without an integration or without a thread id never collide
  assert.equal(await sqlState(() => conversation(t, { external_thread_id: 'wa-123' })), null);
  assert.equal(await sqlState(() => conversation(t, { external_thread_id: 'wa-123' })), null);
  assert.equal(await sqlState(() => conversation(t, { integration_id: t.integration })), null);
  assert.equal(await sqlState(() => conversation(t, { integration_id: t.integration })), null);
});

test('CM-02: messages require text or attachments, a valid direction/status and keep timestamps in order', async () => {
  const t = await tenant();
  const c = await conversation(t);
  assert.equal(await sqlState(() => message(t, c)), null);
  assert.equal(await sqlState(() => message(t, c, { direction: 'sideways' })), '23514');
  assert.equal(await sqlState(() => message(t, c, { status: 'lost' })), '23514');
  for (const status of ['queued', 'sent', 'delivered', 'read', 'failed']) {
    assert.equal(await sqlState(() => message(t, c, { status })), null, status);
  }
  assert.equal(await sqlState(() => message(t, c, { body: '   ' })), '23514', 'blank body and no attachments');
  assert.equal(await sqlState(() => message(t, c, { body: null })), '23514');
  assert.equal(
    await sqlState(() => message(t, c, { body: null, attachments: JSON.stringify([{ file_id: randomUUID(), mime_type: 'image/png' }]) })),
    null,
    'attachment-only message',
  );
  assert.equal(await sqlState(() => message(t, c, { attachments: JSON.stringify({ a: 1 }) })), '23514', 'attachments is an array');

  const at = (min) => new Date(Date.UTC(2026, 4, 1, 12, min)).toISOString();
  assert.equal(await sqlState(() => message(t, c, { sent_at: at(5), delivered_at: at(4) })), '23514', 'delivered before sent');
  assert.equal(await sqlState(() => message(t, c, { sent_at: at(5), read_at: at(1) })), '23514', 'read before sent');
  assert.equal(await sqlState(() => message(t, c, { sent_at: at(5), delivered_at: at(6), read_at: at(7), status: 'read' })), null);
});

test('CM-03: external message ids are unique per conversation; only outbound messages have a sender member', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const c1 = await conversation(t);
  const c2 = await conversation(t);
  assert.equal(await sqlState(() => message(t, c1, { external_id: 'wamid.1' })), null);
  assert.equal(await sqlState(() => message(t, c1, { external_id: 'wamid.1' })), '23505');
  assert.equal(await sqlState(() => message(t, c2, { external_id: 'wamid.1' })), null, 'same id in another conversation');
  assert.equal(await sqlState(() => message(t, c1)), null);
  assert.equal(await sqlState(() => message(t, c1)), null, 'messages without external id never collide');
  assert.equal(await sqlState(() => message(t, c1, { external_id: '' })), '23514');

  const out = (f = {}) => message(t, c1, { direction: 'outbound', ...f });
  assert.equal(await sqlState(() => out({ sender_user_id: t.user })), null);
  assert.equal(await sqlState(() => out({ sender_user_id: other.user })), '23503', 'C9');
  assert.equal(await sqlState(() => message(t, c1, { direction: 'inbound', sender_user_id: t.user })), '23514', 'inbound has no member sender');

  assert.equal(await sqlState(() => insert('messages', { workspace_id: other.ws, conversation_id: c1, direction: 'inbound', body: 'x' })), '23503', 'conversation of another tenant');});

test('messages follow their conversation and templates stay tenant-safe', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const c = await conversation(t);
  const tpl = await template(t);
  const foreignTpl = await template(other);
  assert.equal(await sqlState(() => message(t, c, { direction: 'outbound', template_id: tpl })), null);
  assert.equal(await sqlState(() => message(t, c, { direction: 'outbound', template_id: foreignTpl })), '23503');
  // deleting the template keeps the message (set null); deleting the conversation removes its messages
  const m = await message(t, c, { direction: 'outbound', template_id: tpl });
  await db.query('DELETE FROM crm.message_templates WHERE id = $1', [tpl]);
  const { rows } = await db.query('SELECT template_id FROM crm.messages WHERE id = $1', [m]);
  assert.equal(rows[0].template_id, null);
  await db.query('DELETE FROM crm.conversations WHERE id = $1', [c]);
  const { rows: left } = await db.query('SELECT count(*)::int AS n FROM crm.messages WHERE conversation_id = $1', [c]);
  assert.equal(left[0].n, 0);
});

test('CM-07: message templates validate channel, status and unique active names', async () => {
  const t = await tenant();
  assert.equal(await sqlState(() => template(t, { name: 'Bienvenida' })), null);
  assert.equal(await sqlState(() => template(t, { name: 'bienvenida' })), '23505', 'same channel, same name');
  assert.equal(await sqlState(() => template(t, { name: 'Bienvenida', channel: 'email', subject: 'Hola' })), null, 'same name on another channel');
  assert.equal(await sqlState(() => template(t, { channel: 'call' })), '23514');
  assert.equal(await sqlState(() => template(t, { status: 'sent' })), '23514');
  for (const status of ['draft', 'approved', 'archived']) {
    assert.equal(await sqlState(() => template(t, { status })), null, status);
  }
  assert.equal(await sqlState(() => template(t, { body: ' ' })), '23514');
  assert.equal(await sqlState(() => template(t, { name: ' ' })), '23514');
  assert.equal(await sqlState(() => template(t, { variables: ['nombre', 'empresa'], external_template_id: 'meta-42' })), null);
  const { rows } = await db.query(`SELECT variables FROM crm.message_templates WHERE external_template_id = 'meta-42'`);
  assert.deepEqual(rows[0].variables, ['nombre', 'empresa']);
  // archived templates free their name
  await db.query(`UPDATE crm.message_templates SET archived_at = now() WHERE name = 'Bienvenida' AND channel = 'whatsapp'`);
  assert.equal(await sqlState(() => template(t, { name: 'Bienvenida' })), null);
});

test('CM-13: frequency limits need positive max_messages and per_period_hours', async () => {
  const t = await tenant();
  const limit = (f = {}) =>
    insert('frequency_limits', { workspace_id: t.ws, channel: 'whatsapp', scope: 'person', max_messages: 3, per_period_hours: 24, ...f });
  assert.equal(await sqlState(() => limit()), null);
  assert.equal(await sqlState(() => limit({ max_messages: 0 })), '23514');
  assert.equal(await sqlState(() => limit({ max_messages: -1 })), '23514');
  assert.equal(await sqlState(() => limit({ per_period_hours: 0 })), '23514');
  assert.equal(await sqlState(() => limit({ per_period_hours: -24 })), '23514');
  assert.equal(await sqlState(() => limit({ scope: 'team' })), '23514');
  assert.equal(await sqlState(() => limit({ channel: 'fax' })), '23514');
  // one active limit per channel and scope; inactive ones are history
  assert.equal(await sqlState(() => limit({ max_messages: 5 })), '23505');
  assert.equal(await sqlState(() => limit({ max_messages: 5, active: false })), null);
  assert.equal(await sqlState(() => limit({ scope: 'company' })), null);
  assert.equal(await sqlState(() => limit({ channel: 'any', scope: 'workspace' })), null);
});
