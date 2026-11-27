import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDb, newWorkspace, newMember, newUser, sqlState } from './helpers.mjs';

let db;

before(async () => {
  db = await createDb({ only: ['automation'] });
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
const at = (min) => new Date(Date.UTC(2026, 4, 1, 12, min)).toISOString();

// A workspace with one member, a workflow and a trigger.
async function tenant(name = 'Auto') {
  const ws = await newWorkspace(db, name, { seed: true });
  const user = await newUser(db);
  await newMember(db, { workspaceId: ws, userId: user });
  const workflow = await insert('workflows', { workspace_id: ws, name: `Flujo ${uid()}` });
  const trigger = await insert('triggers', { workspace_id: ws, workflow_id: workflow, event_type: 'lead.created' });
  return { ws, user, workflow, trigger };
}

const workflow = (t, f = {}) => insert('workflows', { workspace_id: t.ws, name: `Flujo ${uid()}`, ...f });
const trigger = (t, f = {}) => insert('triggers', { workspace_id: t.ws, workflow_id: t.workflow, event_type: 'deal.won', ...f });
const action = (t, f = {}) => insert('actions', { workspace_id: t.ws, workflow_id: t.workflow, position: 0, kind: 'notify', ...f });
const execution = (t, f = {}) =>
  insert('executions', { workspace_id: t.ws, workflow_id: t.workflow, dedupe_key: `ev-${uid()}`, ...f });
const run = (sql, params) => sqlState(() => db.query(sql, params));

const MY_TABLES = ['workflows', 'triggers', 'actions', 'executions'];

test('automation tables exist with a PRD comment', async () => {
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
  assert.ok(mine.length >= 5, `expected FKs on the new tables, got ${mine.length}`);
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

test('AU-01/09: workflow status, version and definition checks; unique active name', async () => {
  const t = await tenant();
  for (const status of ['draft', 'active', 'paused', 'archived']) {
    assert.equal(await sqlState(() => workflow(t, { status })), null, status);
  }
  assert.equal(await sqlState(() => workflow(t, { status: 'running' })), '23514');
  assert.equal(await sqlState(() => workflow(t, { version: 0 })), '23514');
  assert.equal(await sqlState(() => workflow(t, { version: -1 })), '23514');
  assert.equal(await sqlState(() => workflow(t, { version: 7 })), null);
  assert.equal(await sqlState(() => workflow(t, { name: ' ' })), '23514');
  assert.equal(await sqlState(() => workflow(t, { definition: JSON.stringify([]) })), '23514', 'definition is an object');
  const name = `Unico ${uid()}`;
  assert.equal(await sqlState(() => workflow(t, { name })), null);
  assert.equal(await sqlState(() => workflow(t, { name: name.toUpperCase() })), '23505');
  await db.query('UPDATE crm.workflows SET archived_at = now() WHERE name = $1', [name]);
  assert.equal(await sqlState(() => workflow(t, { name })), null, 'archived workflows free their name');
  const { rows } = await db.query('SELECT status, version FROM crm.workflows WHERE id = $1', [await workflow(t)]);
  assert.deepEqual(rows[0], { status: 'draft', version: 1 });
});

test('AU-02: a trigger needs an event type or a cron schedule and stays in its workflow tenant', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => trigger(t)), null, 'event only');
  assert.equal(await sqlState(() => trigger(t, { event_type: null, schedule_cron: '0 8 * * 1-5' })), null, 'schedule only');
  assert.equal(await sqlState(() => trigger(t, { schedule_cron: '*/15 * * * *' })), null, 'both');
  assert.equal(await sqlState(() => trigger(t, { event_type: null })), '23514', 'neither');
  assert.equal(await sqlState(() => trigger(t, { event_type: '  ' })), '23514');
  assert.equal(await sqlState(() => trigger(t, { event_type: null, schedule_cron: 'every day' })), '23514', 'cron has five fields');
  assert.equal(await sqlState(() => trigger(t, { conditions: JSON.stringify([]) })), '23514');
  assert.equal(await sqlState(() => trigger(t, { workflow_id: other.workflow })), '23503');
  assert.equal(await sqlState(() => insert('triggers', { workspace_id: other.ws, workflow_id: t.workflow, event_type: 'x' })), '23503');
  // triggers follow their workflow
  const w = await workflow(t);
  await insert('triggers', { workspace_id: t.ws, workflow_id: w, event_type: 'lead.created' });
  await db.query('DELETE FROM crm.workflows WHERE id = $1', [w]);
  const { rows } = await db.query('SELECT count(*)::int AS n FROM crm.triggers WHERE workflow_id = $1', [w]);
  assert.equal(rows[0].n, 0);
});

test('AU-03..07, AU-11: actions have a kind, a unique deferrable position and an approval flag', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const kinds = ['assign', 'create_task', 'send_message', 'update_field', 'wait', 'branch', 'webhook', 'notify'];
  for (const [position, kind] of kinds.entries()) {
    assert.equal(await sqlState(() => action(t, { position, kind })), null, kind);
  }
  assert.equal(await sqlState(() => action(t, { position: 20, kind: 'teleport' })), '23514');
  assert.equal(await sqlState(() => action(t, { position: 20, kind: 'notify', config: JSON.stringify([]) })), '23514');
  assert.equal(await sqlState(() => action(t, { position: -1 })), '23514');
  assert.equal(await sqlState(() => action(t, { position: 3 })), '23505', 'position 3 is taken in this workflow');
  assert.equal(await sqlState(() => action({ ...t, workflow: other.workflow }, { position: 3 })), '23503', 'workflow of another tenant');
  assert.equal(await sqlState(() => action(other, { position: 3 })), null, 'positions are per workflow');

  const { rows: flag } = await db.query('SELECT requires_approval FROM crm.actions WHERE workflow_id = $1 AND position = 2', [t.workflow]);
  assert.equal(flag[0].requires_approval, false, 'no approval unless asked for');
  assert.equal(await sqlState(() => action({ ...t, workflow: other.workflow }, { position: 9, requires_approval: true })), '23503');
  assert.equal(await sqlState(() => action(other, { position: 9, kind: 'send_message', requires_approval: true })), null);

  const { rows } = await db.query(`SELECT condeferrable, condeferred FROM pg_constraint WHERE conname = 'actions_position_key'`);
  assert.deepEqual(rows, [{ condeferrable: true, condeferred: true }]);
  // swap two positions in a single UPDATE: only possible because the constraint is deferred
  await db.query(`UPDATE crm.actions SET position = 1 - position WHERE workflow_id = $1 AND position IN (0, 1)`, [t.workflow]);
  const order = (await db.query('SELECT kind FROM crm.actions WHERE workflow_id = $1 AND position < 2 ORDER BY position', [t.workflow])).rows.map((r) => r.kind);
  assert.deepEqual(order, ['create_task', 'assign']);
});

test('AU-12: an execution is unique per (workflow, dedupe_key)', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => execution(t, { dedupe_key: 'lead.created:abc' })), null);
  assert.equal(await sqlState(() => execution(t, { dedupe_key: 'lead.created:abc' })), '23505', 'same event, same workflow');
  const second = await workflow(t);
  assert.equal(await sqlState(() => execution({ ...t, workflow: second }, { dedupe_key: 'lead.created:abc' })), null, 'same event, another workflow');
  assert.equal(await sqlState(() => execution(other, { dedupe_key: 'lead.created:abc' })), null, 'another tenant');
  assert.equal(await sqlState(() => execution(t, { dedupe_key: ' ' })), '23514');
  assert.equal(await sqlState(() => insert('executions', { workspace_id: t.ws, workflow_id: t.workflow })), '23502', 'dedupe_key is required');
  assert.equal(await sqlState(() => execution({ ...t, workflow: other.workflow })), '23503', 'workflow of another tenant');
});

test('AU-08: attempts stay between 0 and max_attempts; finished_at is not before started_at', async () => {
  const t = await tenant();
  assert.equal(await sqlState(() => execution(t)), null);
  assert.equal(await sqlState(() => execution(t, { attempts: -1 })), '23514');
  assert.equal(await sqlState(() => execution(t, { attempts: 4 })), '23514', 'default max_attempts is 3');
  assert.equal(await sqlState(() => execution(t, { attempts: 3 })), null);
  assert.equal(await sqlState(() => execution(t, { attempts: 5, max_attempts: 5 })), null);
  assert.equal(await sqlState(() => execution(t, { attempts: 0, max_attempts: 0 })), '23514');
  assert.equal(await sqlState(() => execution(t, { max_attempts: 0 })), '23514');
  const id = await execution(t, { max_attempts: 2 });
  assert.equal(await run('UPDATE crm.executions SET attempts = 3 WHERE id = $1', [id]), '23514');
  assert.equal(await run('UPDATE crm.executions SET attempts = 2 WHERE id = $1', [id]), null);

  assert.equal(await sqlState(() => execution(t, { status: 'failed', started_at: at(10), finished_at: at(5) })), '23514');
  assert.equal(await sqlState(() => execution(t, { status: 'failed', started_at: at(10), finished_at: at(10) })), null);
  assert.equal(await sqlState(() => execution(t, { status: 'succeeded', started_at: at(10), finished_at: at(11) })), null);
  assert.equal(await sqlState(() => execution(t, { status: 'succeeded' })), '23514', 'finished runs are stamped');
  assert.equal(await sqlState(() => execution(t, { status: 'running' })), '23514', 'a running execution has started');
  assert.equal(await sqlState(() => execution(t, { status: 'running', started_at: at(1) })), null);
  assert.equal(await sqlState(() => execution(t, { status: 'cancelled', finished_at: at(2) })), null, 'cancelled before it started');
  assert.equal(await sqlState(() => execution(t, { status: 'waiting_approval' })), null);
  assert.equal(await sqlState(() => execution(t, { status: 'paused' })), '23514');
  assert.equal(await sqlState(() => execution(t, { steps: JSON.stringify({ a: 1 }) })), '23514', 'steps is an array');
  assert.equal(await sqlState(() => execution(t, { steps: JSON.stringify([{ action: 'notify', ok: true }]) })), null);
});

test('AU-10: a simulated execution always has status simulated', async () => {
  const t = await tenant();
  assert.equal(await sqlState(() => execution(t, { simulated: true })), '23514', 'queued dry run');
  assert.equal(await sqlState(() => execution(t, { simulated: true, status: 'succeeded', started_at: at(1), finished_at: at(2) })), '23514');
  assert.equal(await sqlState(() => execution(t, { simulated: true, status: 'simulated', started_at: at(1), finished_at: at(2) })), null);
  assert.equal(await sqlState(() => execution(t, { simulated: false, status: 'simulated', finished_at: at(2) })), '23514', 'only dry runs are simulated');
  const id = await execution(t);
  assert.equal(await run('UPDATE crm.executions SET simulated = true WHERE id = $1', [id]), '23514');
  assert.equal(await run(`UPDATE crm.executions SET simulated = true, status = 'simulated', finished_at = now() WHERE id = $1`, [id]), null);
  const real = await execution(t);
  const { rows } = await db.query('SELECT simulated FROM crm.executions WHERE id = $1', [real]);
  assert.equal(rows[0].simulated, false, 'real runs default to simulated = false');
});

test('executions: subject pair, tenant-safe trigger of the same workflow and C9 approver', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const second = await workflow(t);
  assert.equal(await sqlState(() => execution(t, { subject_type: 'lead', subject_id: randomUUID() })), null);
  for (const subject_type of ['company', 'person', 'lead', 'deal', 'candidate', 'customer']) {
    assert.equal(await sqlState(() => execution(t, { subject_type, subject_id: randomUUID() })), null, subject_type);
  }
  assert.equal(await sqlState(() => execution(t, { subject_type: 'invoice', subject_id: randomUUID() })), '23514');
  assert.equal(await sqlState(() => execution(t, { subject_type: 'lead' })), '23514', 'type without id');
  assert.equal(await sqlState(() => execution(t, { subject_id: randomUUID() })), '23514', 'id without type');

  assert.equal(await sqlState(() => execution(t, { trigger_id: t.trigger })), null);
  assert.equal(await sqlState(() => execution(t, { trigger_id: other.trigger })), '23503', 'trigger of another tenant');
  assert.equal(await sqlState(async () => execution(t, { trigger_id: await insert('triggers', { workspace_id: t.ws, workflow_id: second, event_type: 'x' }) })), '23503', 'trigger of another workflow');
  assert.equal(await sqlState(() => execution(t, { approved_by: t.user })), null);
  assert.equal(await sqlState(() => execution(t, { approved_by: other.user })), '23503', 'C9');
  assert.equal(await sqlState(async () => execution(t, { approved_by: await newUser(db) })), '23503', 'C9: not a member');

  // deleting a trigger keeps the run; a workflow with runs cannot be deleted
  const e = await execution(t, { trigger_id: t.trigger });
  await db.query('DELETE FROM crm.triggers WHERE id = $1', [t.trigger]);
  const { rows } = await db.query('SELECT trigger_id, workflow_id FROM crm.executions WHERE id = $1', [e]);
  assert.deepEqual(rows[0], { trigger_id: null, workflow_id: t.workflow });
  assert.ok(['23001', '23503'].includes(await run('DELETE FROM crm.workflows WHERE id = $1', [t.workflow])));
});
