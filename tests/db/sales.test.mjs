import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDb, newWorkspace, newMember, newUser, sqlState } from './helpers.mjs';

let db;

before(async () => {
  db = await createDb({ only: ['core', 'catalog', 'sales'] });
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

// A workspace with one member, a company, a person, a pipeline with 3 stages and loss reasons.
async function tenant(name = 'Sales') {
  const ws = await newWorkspace(db, name, { seed: true });
  const user = await newUser(db);
  await newMember(db, { workspaceId: ws, userId: user });
  const company = await insert('companies', { workspace_id: ws, legal_name: `Empresa ${uid()} SAS` });
  const person = await insert('people', { workspace_id: ws, full_name: `Persona ${uid()}` });
  const pipeline = await insert('pipelines', { workspace_id: ws, name: 'Ventas', is_default: true });
  const stage = async (position, kind = 'open', pipelineId = pipeline) =>
    insert('pipeline_stages', { workspace_id: ws, pipeline_id: pipelineId, name: `Etapa ${position}-${uid()}`, position, kind });
  const stages = { new: await stage(0), won: await stage(1, 'won'), lost: await stage(2, 'lost') };
  const leadReason = await insert('loss_reasons', { workspace_id: ws, kind: 'lead', name: 'No interesado' });
  const dealReason = await insert('loss_reasons', { workspace_id: ws, kind: 'deal', name: 'Precio' });
  return { ws, user, company, person, pipeline, stage, stages, leadReason, dealReason };
}

const lead = (t, f = {}) =>
  insert('leads', { workspace_id: t.ws, person_id: t.person, next_action: 'Llamar para calificar', ...f });
const deal = (t, f = {}) =>
  insert('deals', {
    workspace_id: t.ws, title: `Trato ${uid()}`, pipeline_id: t.pipeline, stage_id: t.stages.new, company_id: t.company, ...f,
  });
const product = (ws) => insert('products', { workspace_id: ws, code: `P-${uid()}`, name: 'Producto' });
const plan = (ws, productId) => insert('plans', { workspace_id: ws, product_id: productId, code: `PL-${uid()}`, name: 'Plan' });

test('sales tables exist with the contract names and a PRD comment', async () => {
  const expected = [
    'lead_sources', 'loss_reasons', 'scoring_rules', 'leads', 'lead_scores', 'pipelines', 'pipeline_stages',
    'deals', 'deal_stage_history', 'deal_items', 'proposals', 'proposal_items', 'proposal_approvals',
  ];
  for (const t of expected) {
    const { rows } = await db.query(`SELECT obj_description(to_regclass($1), 'pg_class') AS c`, [`crm.${t}`]);
    assert.match(rows[0].c ?? '', /^PRD: /, `crm.${t}`);
  }
});

test('LE-02: lead score stays between 0 and 100', async () => {
  const t = await tenant();
  assert.equal(await sqlState(() => lead(t, { score: -1 })), '23514');
  assert.equal(await sqlState(() => lead(t, { score: 101 })), '23514');
  assert.equal(await sqlState(() => lead(t, { score: 0 })), null);
  assert.equal(await sqlState(() => lead(t, { score: 100 })), null);
  const l = await lead(t);
  const s = (score) =>
    insert('lead_scores', { workspace_id: t.ws, lead_id: l, score, factors: JSON.stringify({ source: 10 }), rule_version: 1 });
  assert.equal(await sqlState(() => s(101)), '23514');
  assert.equal(await sqlState(() => s(-5)), '23514');
  assert.equal(await sqlState(() => s(72)), null);
});

test('LE-12: an open lead requires a non-empty next action', async () => {
  const t = await tenant();
  for (const status of ['new', 'contacted', 'qualified']) {
    assert.equal(await sqlState(() => lead(t, { status, next_action: null })), '23514', `${status} without next action`);
    assert.equal(await sqlState(() => lead(t, { status, next_action: '   ' })), '23514', `${status} with blank next action`);
    assert.equal(await sqlState(() => lead(t, { status })), null, `${status} with next action`);
  }
  // clearing the next action of an open lead is rejected too
  const l = await lead(t);
  assert.equal(await sqlState(() => db.query(`UPDATE crm.leads SET next_action = NULL WHERE id = $1`, [l])), '23514');
  assert.equal(await sqlState(() => lead(t, { status: 'bogus' })), '23514');
});

test('LE-10: a discarded lead requires a discard reason of kind lead', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const discarded = (f = {}) => lead(t, { status: 'discarded', next_action: null, ...f });
  assert.equal(await sqlState(() => discarded()), '23514', 'no reason');
  assert.equal(await sqlState(() => discarded({ discard_reason_id: t.leadReason })), null, 'closed lead needs no next action');
  assert.equal(await sqlState(() => discarded({ discard_reason_id: t.dealReason })), '23514', 'deal reasons are not lead reasons');
  assert.equal(await sqlState(() => discarded({ discard_reason_id: other.leadReason })), '23503', 'reason of another workspace');
  // discarding an existing lead
  const l = await lead(t);
  assert.equal(await sqlState(() => db.query(`UPDATE crm.leads SET status = 'discarded' WHERE id = $1`, [l])), '23514');
  assert.equal(
    await sqlState(() => db.query(`UPDATE crm.leads SET status = 'discarded', discard_reason_id = $2 WHERE id = $1`, [l, t.leadReason])),
    null,
  );
});

test('LE-01: a lead needs a person or a company and both must live in the same tenant', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => insert('leads', { workspace_id: t.ws, next_action: 'x' })), '23514');
  assert.equal(await sqlState(() => insert('leads', { workspace_id: t.ws, company_id: t.company, next_action: 'x' })), null);
  assert.equal(
    await sqlState(() => insert('leads', { workspace_id: t.ws, person_id: t.person, company_id: t.company, next_action: 'x' })),
    null,
  );
  assert.equal(await sqlState(() => lead(t, { person_id: other.person })), '23503');
  assert.equal(await sqlState(() => lead(t, { person_id: null, company_id: other.company })), '23503');
});

test('C9: lead owner must be a member of the workspace; source and territory stay in the tenant', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const stranger = await newUser(db);
  assert.equal(await sqlState(() => lead(t, { owner_id: t.user })), null);
  assert.equal(await sqlState(() => lead(t, { owner_id: other.user })), '23503');
  assert.equal(await sqlState(() => lead(t, { owner_id: stranger })), '23503');
  const foreignSource = await insert('lead_sources', { workspace_id: other.ws, name: 'Web', kind: 'web' });
  const source = await insert('lead_sources', { workspace_id: t.ws, name: 'Web', kind: 'web' });
  assert.equal(await sqlState(() => lead(t, { source_id: foreignSource })), '23503');
  assert.equal(await sqlState(() => lead(t, { source_id: source })), null);
  const foreignTerritory = await insert('territories', { workspace_id: other.ws, kind: 'city', name: 'Cali' });
  assert.equal(await sqlState(() => lead(t, { territory_id: foreignTerritory })), '23503');
});

test('lead conversion links the lead to its deal inside the tenant', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const l = await lead(t);
  const d = await deal(t, { lead_id: l });
  const foreignDeal = await deal(other);

  const convert = (leadId, dealId) =>
    db.query(`UPDATE crm.leads SET status = 'converted', converted_deal_id = $2 WHERE id = $1`, [leadId, dealId]);
  assert.equal(await sqlState(() => db.query(`UPDATE crm.leads SET status = 'converted' WHERE id = $1`, [l])), '23514', 'converted needs a deal');
  assert.equal(await sqlState(() => db.query(`UPDATE crm.leads SET converted_deal_id = $2 WHERE id = $1`, [l, d])), '23514', 'a deal link needs status converted');
  assert.equal(await sqlState(() => convert(l, foreignDeal)), '23503');
  assert.equal(await sqlState(() => convert(l, d)), null);
  const { rows } = await db.query('SELECT status, converted_deal_id FROM crm.leads WHERE id = $1', [l]);
  assert.deepEqual(rows[0], { status: 'converted', converted_deal_id: d });
  // a deal that converted a lead cannot be deleted from under it
  assert.ok(['23001', '23503'].includes(await sqlState(() => db.query('DELETE FROM crm.deals WHERE id = $1', [d]))));
});

test('lead_scores are tenant-safe and follow their lead', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const l = await lead(t);
  assert.equal(await sqlState(() => insert('lead_scores', { workspace_id: other.ws, lead_id: l, score: 10 })), '23503');
  await insert('lead_scores', { workspace_id: t.ws, lead_id: l, score: 10 });
  const { rows: cols } = await db.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'crm' AND table_name = 'lead_scores'`,
  );
  assert.ok(!cols.some((c) => c.column_name === 'updated_at'), 'append-only: no updated_at');
});

test('scoring rules: weight range, version and unique name per version', async () => {
  const t = await tenant();
  const rule = (f) => insert('scoring_rules', { workspace_id: t.ws, name: 'Tiene NIT', ...f });
  assert.equal(await sqlState(() => rule({ weight: 10 })), null);
  assert.equal(await sqlState(() => rule({ weight: 10 })), '23505');
  assert.equal(await sqlState(() => rule({ weight: 12, version: 2 })), null);
  assert.equal(await sqlState(() => rule({ name: 'Otra', weight: 101 })), '23514');
  assert.equal(await sqlState(() => rule({ name: 'Otra', weight: -101 })), '23514');
  assert.equal(await sqlState(() => rule({ name: 'Otra', version: 0 })), '23514');
});

test('lead sources and loss reasons: unique names and kinds', async () => {
  const t = await tenant();
  const source = (f) => insert('lead_sources', { workspace_id: t.ws, name: 'Referido', kind: 'referral', ...f });
  assert.equal(await sqlState(() => source()), null);
  assert.equal(await sqlState(() => source({ name: 'referido' })), '23505');
  assert.equal(await sqlState(() => source({ name: 'Otro', kind: 'smoke_signal' })), '23514');
  const reason = (f) => insert('loss_reasons', { workspace_id: t.ws, kind: 'lead', name: 'Sin presupuesto', ...f });
  assert.equal(await sqlState(() => reason()), null);
  assert.equal(await sqlState(() => reason({ name: 'SIN PRESUPUESTO' })), '23505');
  assert.equal(await sqlState(() => reason({ kind: 'deal' })), null, 'same name for the other kind');
  assert.equal(await sqlState(() => reason({ kind: 'both', name: 'x' })), '23514');
});

test('PI-02: pipeline stage positions are unique, deferrable and can be swapped in one statement', async () => {
  const t = await tenant();
  const { rows } = await db.query(
    `SELECT condeferrable, condeferred FROM pg_constraint WHERE conname = 'pipeline_stages_position_key'`,
  );
  assert.deepEqual(rows, [{ condeferrable: true, condeferred: true }]);

  const dup = () => t.stage(1);
  assert.equal(await sqlState(dup), '23505', 'position 1 is already taken');
  const second = await t.stage(5, 'open', await insert('pipelines', { workspace_id: t.ws, name: 'Otro' }));
  assert.ok(second, 'positions are per pipeline');

  // swap positions 0 and 1 in a single UPDATE: only possible because the constraint is deferred
  await db.query(`UPDATE crm.pipeline_stages SET position = 1 - position WHERE pipeline_id = $1 AND position IN (0, 1)`, [t.pipeline]);
  const order = (await db.query(`SELECT id FROM crm.pipeline_stages WHERE pipeline_id = $1 ORDER BY position`, [t.pipeline])).rows.map((r) => r.id);
  assert.deepEqual(order, [t.stages.won, t.stages.new, t.stages.lost]);

  assert.equal(await sqlState(() => t.stage(-1, 'open', t.pipeline)), '23514');
  assert.equal(
    await sqlState(() => insert('pipeline_stages', { workspace_id: t.ws, pipeline_id: t.pipeline, name: 'X', position: 9, kind: 'maybe' })),
    '23514',
  );
  assert.equal(
    await sqlState(() => insert('pipeline_stages', { workspace_id: t.ws, pipeline_id: t.pipeline, name: 'X', position: 9, default_probability: 101 })),
    '23514',
  );
});

test('pipelines: one active default per workspace and tenant-safe product', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => insert('pipelines', { workspace_id: t.ws, name: 'Segundo', is_default: true })), '23505');
  assert.equal(await sqlState(() => insert('pipelines', { workspace_id: t.ws, name: 'Segundo' })), null);
  assert.equal(await sqlState(() => insert('pipelines', { workspace_id: t.ws, name: 'ventas' })), '23505', 'name unique among active');
  await db.query('UPDATE crm.pipelines SET archived_at = now() WHERE id = $1', [t.pipeline]);
  assert.equal(await sqlState(() => insert('pipelines', { workspace_id: t.ws, name: 'Nuevo default', is_default: true })), null);
  const foreignProduct = await product(other.ws);
  assert.equal(await sqlState(() => insert('pipelines', { workspace_id: t.ws, name: 'Por producto', product_id: foreignProduct })), '23503');
});

test('PI-11: won and lost deals carry closed_at; lost carries a loss reason of kind deal', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const closed = '2026-03-01T10:00:00Z';
  assert.equal(await sqlState(() => deal(t)), null);
  assert.equal(await sqlState(() => deal(t, { status: 'won' })), '23514', 'won needs closed_at');
  assert.equal(await sqlState(() => deal(t, { status: 'won', closed_at: closed, stage_id: t.stages.won })), null);
  assert.equal(await sqlState(() => deal(t, { status: 'lost', closed_at: closed })), '23514', 'lost needs a reason');
  assert.equal(await sqlState(() => deal(t, { status: 'lost', closed_at: null, loss_reason_id: t.dealReason })), '23514', 'lost needs closed_at');
  assert.equal(await sqlState(() => deal(t, { status: 'lost', closed_at: closed, loss_reason_id: t.leadReason })), '23514', 'lead reason on a deal');
  assert.equal(await sqlState(() => deal(t, { status: 'lost', closed_at: closed, loss_reason_id: other.dealReason })), '23503', 'reason of another tenant');
  assert.equal(await sqlState(() => deal(t, { status: 'lost', closed_at: closed, loss_reason_id: t.dealReason, stage_id: t.stages.lost })), null);
  assert.equal(await sqlState(() => deal(t, { status: 'open', closed_at: closed })), '23514', 'open deals are not closed');
  assert.equal(await sqlState(() => deal(t, { status: 'paused' })), '23514');

  const d = await deal(t);
  assert.equal(await sqlState(() => db.query(`UPDATE crm.deals SET status = 'won' WHERE id = $1`, [d])), '23514');
  assert.equal(await sqlState(() => db.query(`UPDATE crm.deals SET status = 'won', closed_at = now() WHERE id = $1`, [d])), null);
});

test('deals: amount, currency, probability and tenant-safe references', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => deal(t, { amount: -1 })), '23514');
  assert.equal(await sqlState(() => deal(t, { currency: 'cop' })), '23514');
  assert.equal(await sqlState(() => deal(t, { probability: 100.5 })), '23514');
  assert.equal(await sqlState(() => deal(t, { title: ' ' })), '23514');
  assert.equal(await sqlState(() => deal(t, { company_id: other.company })), '23503');
  assert.equal(await sqlState(() => deal(t, { primary_person_id: other.person })), '23503');
  assert.equal(await sqlState(() => deal(t, { primary_person_id: t.person })), null);
  assert.equal(await sqlState(() => deal(t, { owner_id: other.user })), '23503', 'C9');
  assert.equal(await sqlState(() => deal(t, { owner_id: t.user })), null);
  assert.equal(await sqlState(async () => deal(t, { lead_id: await lead(other) })), '23503');
  assert.equal(await sqlState(async () => deal(t, { product_id: await product(other.ws) })), '23503');
  assert.equal(await sqlState(async () => deal(t, { product_id: await product(t.ws) })), null);
});

test('a deal stage must belong to the deal pipeline', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const second = await insert('pipelines', { workspace_id: t.ws, name: 'Segundo' });
  const foreignStage = await t.stage(0, 'open', second);
  assert.equal(await sqlState(() => deal(t, { stage_id: foreignStage })), '23503', 'stage of another pipeline');
  assert.equal(await sqlState(() => deal(t, { pipeline_id: second, stage_id: foreignStage })), null);
  assert.equal(await sqlState(() => deal(t, { stage_id: other.stages.new })), '23503', 'stage of another tenant');
  const d = await deal(t);
  assert.equal(await sqlState(() => db.query(`UPDATE crm.deals SET stage_id = $2 WHERE id = $1`, [d, foreignStage])), '23503');
  assert.equal(await sqlState(() => db.query(`UPDATE crm.deals SET stage_id = $2 WHERE id = $1`, [d, t.stages.won])), null);
});

test('deals are searchable by title and description', async () => {
  const t = await tenant();
  const d = await deal(t, { title: 'Renovacion flota Andina', description: 'Incluye logistica urbana' });
  await deal(t, { title: 'Otro trato' });
  const find = async (q) =>
    (await db.query(`SELECT id FROM crm.deals WHERE workspace_id = $1 AND search @@ plainto_tsquery('simple', $2)`, [t.ws, q])).rows.map((r) => r.id);
  assert.deepEqual(await find('andina'), [d]);
  assert.deepEqual(await find('logistica'), [d]);
  assert.deepEqual(await find('inexistente'), []);
  const l = await lead(t, { title: 'Interesado en WhatsApp', next_action: 'Enviar demo' });
  const hits = await db.query(`SELECT id FROM crm.leads WHERE workspace_id = $1 AND search @@ plainto_tsquery('simple', 'demo')`, [t.ws]);
  assert.deepEqual(hits.rows.map((r) => r.id), [l]);
});

test('deal_stage_history is an append-only event table with tenant-safe references', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const d = await deal(t);
  const move = (f) => insert('deal_stage_history', { workspace_id: t.ws, deal_id: d, to_stage_id: t.stages.won, ...f });
  assert.equal(await sqlState(() => move({})), null, 'initial move (no from stage)');
  assert.equal(await sqlState(() => move({ from_stage_id: t.stages.new, changed_by: t.user })), null);
  assert.equal(await sqlState(() => move({ from_stage_id: t.stages.won })), '23514', 'from and to must differ');
  assert.equal(await sqlState(() => move({ to_stage_id: other.stages.won })), '23503');
  assert.equal(await sqlState(() => move({ changed_by: other.user })), '23503', 'C9');
  assert.equal(await sqlState(() => insert('deal_stage_history', { workspace_id: other.ws, deal_id: d, to_stage_id: other.stages.won })), '23503');
  const { rows } = await db.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'crm' AND table_name = 'deal_stage_history'`,
  );
  const cols = new Set(rows.map((r) => r.column_name));
  assert.ok(cols.has('changed_at') && cols.has('created_at'));
  assert.ok(!cols.has('updated_at') && !cols.has('revision'), 'event table has no update bookkeeping');
  // history keeps stages and deals alive
  assert.ok(['23001', '23503'].includes(await sqlState(() => db.query('DELETE FROM crm.pipeline_stages WHERE id = $1', [t.stages.won]))));
  assert.ok(['23001', '23503'].includes(await sqlState(() => db.query('DELETE FROM crm.deals WHERE id = $1', [d]))));
});

test('deal_items: positive quantity, discount range, plan must belong to the product', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const d = await deal(t);
  const p1 = await product(t.ws);
  const p2 = await product(t.ws);
  const plan1 = await plan(t.ws, p1);
  const item = (f) => insert('deal_items', { workspace_id: t.ws, deal_id: d, product_id: p1, unit_price: 50000, ...f });
  assert.equal(await sqlState(() => item({})), null);
  assert.equal(await sqlState(() => item({ plan_id: plan1 })), null);
  assert.equal(await sqlState(() => item({ product_id: p2, plan_id: plan1 })), '23503', 'plan of another product');
  assert.equal(await sqlState(() => item({ quantity: 0 })), '23514');
  assert.equal(await sqlState(() => item({ unit_price: -1 })), '23514');
  assert.equal(await sqlState(() => item({ discount_pct: 100.01 })), '23514');
  assert.equal(await sqlState(async () => item({ product_id: await product(other.ws) })), '23503');
  const foreignOffer = await insert('offers', { workspace_id: other.ws, product_id: await product(other.ws), name: 'Promo' });
  assert.equal(await sqlState(() => item({ offer_id: foreignOffer })), '23503');
  const offer = await insert('offers', { workspace_id: t.ws, product_id: p1, name: 'Promo' });
  assert.equal(await sqlState(() => item({ offer_id: offer })), null);
});

test('proposals: version per number, sent stamp, items and tenant-safe approvals', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const d = await deal(t);
  const proposal = (f) => insert('proposals', { workspace_id: t.ws, deal_id: d, number: `PR-${uid()}`, ...f });
  assert.equal(await sqlState(() => proposal({ number: 'PR-1' })), null);
  assert.equal(await sqlState(() => proposal({ number: 'PR-1' })), '23505', 'same number and version');
  assert.equal(await sqlState(() => proposal({ number: 'PR-1', version: 2 })), null);
  assert.equal(await sqlState(() => proposal({ status: 'sent' })), '23514', 'sent needs sent_at');
  assert.equal(await sqlState(() => proposal({ status: 'sent', sent_at: new Date() })), null);
  assert.equal(await sqlState(() => proposal({ status: 'draft_v2' })), '23514');
  assert.equal(await sqlState(() => proposal({ total: -1 })), '23514');
  assert.equal(await sqlState(() => proposal({ version: 0 })), '23514');
  assert.equal(await sqlState(() => insert('proposals', { workspace_id: other.ws, deal_id: d, number: 'X' })), '23503');

  const pr = await proposal({});
  const p1 = await product(t.ws);
  const p2 = await product(t.ws);
  const plan1 = await plan(t.ws, p1);
  const line = (f) => insert('proposal_items', { workspace_id: t.ws, proposal_id: pr, description: 'Licencia', unit_price: 1000, ...f });
  assert.equal(await sqlState(() => line({})), null, 'free-text line');
  assert.equal(await sqlState(() => line({ product_id: p1, plan_id: plan1 })), null);
  assert.equal(await sqlState(() => line({ product_id: p2, plan_id: plan1 })), '23503');
  assert.equal(await sqlState(() => line({ plan_id: plan1 })), '23514', 'a plan line names its product');
  assert.equal(await sqlState(() => line({ description: ' ' })), '23514');
  assert.equal(await sqlState(() => line({ quantity: 0 })), '23514');

  const approval = (f) => insert('proposal_approvals', { workspace_id: t.ws, proposal_id: pr, requested_by: t.user, discount_pct: 25, ...f });
  assert.equal(await sqlState(() => approval({})), null);
  assert.equal(await sqlState(() => approval({ requested_by: other.user })), '23503', 'C9: requester');
  assert.equal(await sqlState(() => approval({ approver_id: other.user })), '23503', 'C9: approver');
  assert.equal(await sqlState(() => approval({ status: 'approved' })), '23514', 'decision needs decided_at');
  assert.equal(await sqlState(() => approval({ status: 'approved', approver_id: t.user, decided_at: new Date() })), null);
  assert.equal(await sqlState(() => approval({ discount_pct: 101 })), '23514');
  assert.equal(await sqlState(() => approval({ status: 'maybe' })), '23514');
});

test('lead and deal tables carry the _base columns, archived_at and a search index', async () => {
  for (const table of ['leads', 'deals']) {
    const { rows } = await db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'crm' AND table_name = $1`,
      [table],
    );
    const cols = new Set(rows.map((r) => r.column_name));
    for (const c of ['id', 'workspace_id', 'created_at', 'updated_at', 'created_by', 'updated_by', 'revision', 'archived_at', 'search']) {
      assert.ok(cols.has(c), `${table}.${c}`);
    }
    const { rows: idx } = await db.query(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'crm' AND tablename = $1 AND indexdef LIKE '%USING gin (search)%'`,
      [table],
    );
    assert.equal(idx.length, 1, `${table} GIN search index`);
  }
});
