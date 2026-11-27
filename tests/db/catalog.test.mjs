import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDb, newWorkspace, newMember, newUser, sqlState } from './helpers.mjs';

let db;

before(async () => {
  db = await createDb({ only: ['catalog'] });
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
const code = () => `P-${randomUUID().slice(0, 8)}`;
const product = (ws, f = {}) => insert('products', { workspace_id: ws, code: code(), name: 'Producto', ...f });
const plan = (ws, productId, f = {}) =>
  insert('plans', { workspace_id: ws, product_id: productId, code: code(), name: 'Plan', ...f });
const offer = (ws, productId, f = {}) =>
  insert('offers', { workspace_id: ws, product_id: productId, name: 'Oferta', ...f });
const price = (ws, planId, f = {}) =>
  insert('price_versions', { workspace_id: ws, plan_id: planId, amount: 100000, valid_from: '2026-01-01T00:00:00Z', ...f });
const rule = (ws, f = {}) => insert('commission_rules', { workspace_id: ws, rate_pct: 10, ...f });
const approved = { status: 'approved', approved_at: '2026-01-01T00:00:00Z' };

test('catalog tables exist with the contract names and a PRD comment', async () => {
  const expected = ['products', 'plans', 'offers', 'price_versions', 'commission_rules'];
  for (const t of expected) {
    const { rows } = await db.query(`SELECT obj_description(to_regclass($1), 'pg_class') AS c`, [`crm.${t}`]);
    assert.match(rows[0].c ?? '', /^PRD: /, `crm.${t}`);
  }
});

test('products: code unique per workspace, kind and status checked', async () => {
  const w1 = await newWorkspace(db);
  const w2 = await newWorkspace(db);
  await product(w1, { code: 'BESTO' });
  assert.equal(await sqlState(() => product(w1, { code: 'BESTO' })), '23505');
  assert.equal(await sqlState(() => product(w2, { code: 'BESTO' })), null, 'other workspace is independent');
  for (const kind of ['subscription', 'transactional', 'service', 'logistics', 'other']) {
    assert.equal(await sqlState(() => product(w1, { kind })), null, kind);
  }
  assert.equal(await sqlState(() => product(w1, { kind: 'saas' })), '23514');
  assert.equal(await sqlState(() => product(w1, { status: 'gone' })), '23514');
  assert.equal(await sqlState(() => product(w1, { code: '  ' })), '23514');
});

test('plans: billing period, trial days, unique code per product, tenant-safe product', async () => {
  const w1 = await newWorkspace(db);
  const w2 = await newWorkspace(db);
  const p1 = await product(w1);
  const p2 = await product(w1);
  const foreign = await product(w2);
  await plan(w1, p1, { code: 'PRO' });
  assert.equal(await sqlState(() => plan(w1, p1, { code: 'PRO' })), '23505');
  assert.equal(await sqlState(() => plan(w1, p2, { code: 'PRO' })), null, 'same code on another product');
  for (const billing_period of ['monthly', 'quarterly', 'yearly', 'one_time', 'per_transaction']) {
    assert.equal(await sqlState(() => plan(w1, p1, { billing_period })), null, billing_period);
  }
  assert.equal(await sqlState(() => plan(w1, p1, { billing_period: 'weekly' })), '23514');
  assert.equal(await sqlState(() => plan(w1, p1, { trial_days: -1 })), '23514');
  assert.equal(await sqlState(() => plan(w1, foreign)), '23503', 'product of another workspace');
});

test('offers: percentage range, exclusive discount, validity window, plan must belong to the product', async () => {
  const ws = await newWorkspace(db);
  const p1 = await product(ws);
  const p2 = await product(ws);
  const plan1 = await plan(ws, p1);
  const plan2 = await plan(ws, p2);
  assert.equal(await sqlState(() => offer(ws, p1, { plan_id: plan1, discount_pct: 15 })), null);
  assert.equal(await sqlState(() => offer(ws, p1, { plan_id: plan2, discount_pct: 15 })), '23503', 'plan of another product');
  assert.equal(await sqlState(() => offer(ws, p1)), null, 'plan is optional');
  assert.equal(await sqlState(() => offer(ws, p1, { discount_pct: 101 })), '23514');
  assert.equal(await sqlState(() => offer(ws, p1, { discount_pct: -1 })), '23514');
  assert.equal(await sqlState(() => offer(ws, p1, { discount_amount: -5 })), '23514');
  assert.equal(await sqlState(() => offer(ws, p1, { discount_pct: 10, discount_amount: 5000 })), '23514');
  assert.equal(await sqlState(() => offer(ws, p1, { kind: 'coupon' })), '23514');
  assert.equal(
    await sqlState(() => offer(ws, p1, { valid_from: '2026-02-01T00:00:00Z', valid_to: '2026-01-01T00:00:00Z' })),
    '23514',
  );
  assert.equal(await sqlState(() => offer(ws, p1, { currency: 'cop' })), '23514');
});

test('price_versions: approved versions of a plan never overlap', async () => {
  const ws = await newWorkspace(db);
  const pl = await product(ws).then((p) => plan(ws, p));
  const other = await product(ws).then((p) => plan(ws, p));

  assert.equal(
    await sqlState(() => price(ws, pl, { ...approved, valid_from: '2026-01-01T00:00:00Z', valid_to: '2026-07-01T00:00:00Z' })),
    null,
  );
  // overlapping approved range
  assert.equal(
    await sqlState(() => price(ws, pl, { ...approved, valid_from: '2026-06-01T00:00:00Z', valid_to: '2026-12-01T00:00:00Z' })),
    '23P01',
  );
  // open-ended approved range that reaches into the first one
  assert.equal(await sqlState(() => price(ws, pl, { ...approved, valid_from: '2026-03-01T00:00:00Z' })), '23P01');
  // adjacent ranges are fine (upper bound is exclusive)
  assert.equal(
    await sqlState(() => price(ws, pl, { ...approved, valid_from: '2026-07-01T00:00:00Z', valid_to: '2027-01-01T00:00:00Z' })),
    null,
  );
  // open-ended after the last one
  assert.equal(await sqlState(() => price(ws, pl, { ...approved, valid_from: '2027-01-01T00:00:00Z' })), null);
  // now anything later overlaps the open-ended version
  assert.equal(await sqlState(() => price(ws, pl, { ...approved, valid_from: '2030-01-01T00:00:00Z' })), '23P01');
  // other plans are independent
  assert.equal(await sqlState(() => price(ws, other, { ...approved })), null);
  // drafts, pending and retired may overlap anything
  for (const status of ['draft', 'pending_approval', 'retired']) {
    assert.equal(await sqlState(() => price(ws, pl, { status, valid_from: '2026-02-01T00:00:00Z' })), null, status);
  }
});

test('price_versions: promoting an overlapping draft to approved is rejected', async () => {
  const ws = await newWorkspace(db);
  const pl = await product(ws).then((p) => plan(ws, p));
  await price(ws, pl, { ...approved, valid_from: '2026-01-01T00:00:00Z', valid_to: '2027-01-01T00:00:00Z' });
  const draft = await price(ws, pl, { valid_from: '2026-06-01T00:00:00Z', valid_to: '2026-09-01T00:00:00Z' });
  assert.equal(
    await sqlState(() => db.query(`UPDATE crm.price_versions SET status = 'approved', approved_at = now() WHERE id = $1`, [draft])),
    '23P01',
  );
  // retire the first one, then the draft can be approved
  await db.query(`UPDATE crm.price_versions SET status = 'retired' WHERE plan_id = $1 AND status = 'approved'`, [pl]);
  assert.equal(
    await sqlState(() => db.query(`UPDATE crm.price_versions SET status = 'approved', approved_at = now() WHERE id = $1`, [draft])),
    null,
  );
});

test('price_versions: amount, tax rate, validity, approval stamp and tenant-safe approver', async () => {
  const w1 = await newWorkspace(db, 'PV1', { seed: true });
  const w2 = await newWorkspace(db, 'PV2', { seed: true });
  const member = await newUser(db);
  const foreign = await newUser(db);
  await newMember(db, { workspaceId: w1, userId: member });
  await newMember(db, { workspaceId: w2, userId: foreign });
  const pl = await product(w1).then((p) => plan(w1, p));
  const foreignPlan = await product(w2).then((p) => plan(w2, p));

  assert.equal(await sqlState(() => price(w1, pl, { amount: -1 })), '23514');
  assert.equal(await sqlState(() => price(w1, pl, { tax_rate: 101 })), '23514');
  assert.equal(await sqlState(() => price(w1, pl, { currency: 'US' })), '23514');
  assert.equal(
    await sqlState(() => price(w1, pl, { valid_from: '2026-02-01T00:00:00Z', valid_to: '2026-02-01T00:00:00Z' })),
    '23514',
  );
  assert.equal(await sqlState(() => price(w1, pl, { status: 'live' })), '23514');
  assert.equal(await sqlState(() => price(w1, pl, { status: 'approved' })), '23514', 'approved needs approved_at');
  assert.equal(await sqlState(() => price(w1, pl, { approved_by: foreign })), '23503', 'C9: member of another workspace');
  assert.equal(await sqlState(() => price(w1, pl, { approved_by: member })), null);
  assert.equal(await sqlState(() => price(w1, foreignPlan)), '23503', 'plan of another workspace');
});

test('commission_rules: needs a rate or a fixed amount, ranges, role must exist, plan must match product', async () => {
  const w1 = await newWorkspace(db, 'CR1', { seed: true });
  const w2 = await newWorkspace(db, 'CR2');
  const p1 = await product(w1);
  const p2 = await product(w1);
  const plan1 = await plan(w1, p1);

  assert.equal(await sqlState(() => rule(w1)), null, 'global rule (no product, plan or role)');
  assert.equal(await sqlState(() => rule(w1, { rate_pct: null, fixed_amount: 50000 })), null);
  assert.equal(await sqlState(() => rule(w1, { rate_pct: null })), '23514', 'rate or fixed amount required');
  assert.equal(await sqlState(() => rule(w1, { rate_pct: 100.01 })), '23514');
  assert.equal(await sqlState(() => rule(w1, { rate_pct: -1 })), '23514');
  assert.equal(await sqlState(() => rule(w1, { fixed_amount: -1 })), '23514');
  assert.equal(await sqlState(() => rule(w1, { version: 0 })), '23514');
  assert.equal(await sqlState(() => rule(w1, { status: 'live' })), '23514');
  assert.equal(
    await sqlState(() => rule(w1, { valid_from: '2026-02-01T00:00:00Z', valid_to: '2026-01-01T00:00:00Z' })),
    '23514',
  );

  assert.equal(await sqlState(() => rule(w1, { product_id: p1, plan_id: plan1 })), null);
  assert.equal(await sqlState(() => rule(w1, { product_id: p2, plan_id: plan1 })), '23503', 'plan of another product');
  assert.equal(await sqlState(() => rule(w1, { plan_id: plan1 })), '23514', 'a plan rule names its product');

  assert.equal(await sqlState(() => rule(w1, { role_key: 'ventas' })), null, 'role key from the seeded matrix');
  assert.equal(await sqlState(() => rule(w1, { role_key: 'ghost' })), '23503');
  assert.equal(await sqlState(() => rule(w2, { role_key: 'ventas' })), '23503', 'workspace without that role');
  const foreignProduct = await product(w2);
  assert.equal(await sqlState(() => rule(w1, { product_id: foreignProduct })), '23503');
});

test('a used role cannot be deleted and a re-keyed role updates the rules that use it', async () => {
  const ws = await newWorkspace(db, 'CR3', { seed: true });
  await db.query(`INSERT INTO crm.roles (workspace_id, key, name) VALUES ($1, 'closer', 'Closer')`, [ws]);
  const id = await rule(ws, { role_key: 'closer' });
  assert.ok(['23001', '23503'].includes(await sqlState(() => db.query(`DELETE FROM crm.roles WHERE workspace_id = $1 AND key = 'closer'`, [ws]))));
  await db.query(`UPDATE crm.roles SET key = 'closer_pro' WHERE workspace_id = $1 AND key = 'closer'`, [ws]);
  const { rows } = await db.query('SELECT role_key FROM crm.commission_rules WHERE id = $1', [id]);
  assert.equal(rows[0].role_key, 'closer_pro');
});

test('catalog tables expose the _base columns and archive instead of delete', async () => {
  for (const t of ['products', 'plans', 'offers']) {
    const { rows } = await db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'crm' AND table_name = $1`,
      [t],
    );
    const cols = new Set(rows.map((r) => r.column_name));
    for (const c of ['id', 'workspace_id', 'created_at', 'updated_at', 'created_by', 'updated_by', 'revision', 'archived_at']) {
      assert.ok(cols.has(c), `${t}.${c}`);
    }
  }
  const ws = await newWorkspace(db);
  const p = await product(ws);
  await db.query('UPDATE crm.products SET archived_at = now() WHERE id = $1', [p]);
  const { rows } = await db.query('SELECT archived_at FROM crm.products WHERE id = $1', [p]);
  assert.ok(rows[0].archived_at);
});
