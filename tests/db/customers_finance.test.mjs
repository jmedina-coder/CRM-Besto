import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDb, newWorkspace, newMember, newUser, sqlState } from './helpers.mjs';

let db;

before(async () => {
  db = await createDb({ only: ['core', 'integrations', 'catalog', 'sales', 'customers_finance'] });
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

// A workspace with a member, a company, a deal, a product with a plan, an integration and a customer.
async function tenant(name = 'Finance') {
  const ws = await newWorkspace(db, name, { seed: true });
  const user = await newUser(db);
  await newMember(db, { workspaceId: ws, userId: user });
  const company = await insert('companies', { workspace_id: ws, legal_name: `Empresa ${uid()} SAS` });
  const pipeline = await insert('pipelines', { workspace_id: ws, name: 'Ventas' });
  const stage = await insert('pipeline_stages', { workspace_id: ws, pipeline_id: pipeline, name: 'Nuevo', position: 0 });
  const deal = await insert('deals', { workspace_id: ws, title: 'Trato', pipeline_id: pipeline, stage_id: stage, company_id: company });
  const product = await insert('products', { workspace_id: ws, code: `P-${uid()}`, name: 'Producto' });
  const plan = await insert('plans', { workspace_id: ws, product_id: product, code: `PL-${uid()}`, name: 'Plan' });
  const integration = await insert('integrations', { workspace_id: ws, kind: 'besto', name: `Besto ${uid()}` });
  const customer = await insert('customers', { workspace_id: ws, company_id: company, product_id: product });
  return { ws, user, company, deal, product, plan, integration, customer };
}

const MY_TABLES = [
  'customers', 'subscription_references', 'health_scores', 'revenue_events', 'commissions', 'sales_goals', 'capacity_plans',
];

const sub = (t, f = {}) =>
  insert('subscription_references', {
    workspace_id: t.ws, customer_id: t.customer, integration_id: t.integration, external_subscription_id: `sub_${uid()}`, ...f,
  });
const revenue = (t, f = {}) => insert('revenue_events', { workspace_id: t.ws, kind: 'billing', amount: 1000, ...f });
const commission = (t, f = {}) =>
  insert('commissions', { workspace_id: t.ws, deal_id: t.deal, seller_id: t.user, base_amount: 1000, rate_pct: 10, amount: 100, ...f });
const goal = (t, f = {}) =>
  insert('sales_goals', {
    workspace_id: t.ws, scope: 'workspace', metric: 'revenue', period_start: '2026-01-01', period_end: '2026-01-31', target: 5000, ...f,
  });
const plan = (t, f = {}) => insert('capacity_plans', { workspace_id: t.ws, name: `Plan ${uid()}`, ...f });

test('customers, finance tables exist with a PRD comment', async () => {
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
  assert.ok(mine.length >= 20, `expected many FKs on the new tables, got ${mine.length}`);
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

test('CS-01: one live customer per (company, product); churned or archived customers free the slot', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const make = (f = {}) => insert('customers', { workspace_id: t.ws, company_id: t.company, product_id: t.product, ...f });
  assert.equal(await sqlState(() => make()), '23505', 'same company and product');
  // another product, or the same product in another workspace, is fine
  const p2 = await insert('products', { workspace_id: t.ws, code: `P-${uid()}`, name: 'Otro' });
  assert.equal(await sqlState(() => make({ product_id: p2 })), null);
  assert.equal(await sqlState(() => insert('customers', { workspace_id: other.ws, company_id: other.company, product_id: other.product })), '23505');
  // a NULL product is one value
  assert.equal(await sqlState(() => make({ product_id: null })), null);
  assert.equal(await sqlState(() => make({ product_id: null })), '23505', 'two live customers without product');
  // churn frees the slot
  await db.query(`UPDATE crm.customers SET status = 'churned', cancelled_at = now() WHERE id = $1`, [t.customer]);
  assert.equal(await sqlState(() => make()), null, 'a new live customer after churn');
  // archiving frees it too
  await db.query(`UPDATE crm.customers SET archived_at = now() WHERE workspace_id = $1 AND product_id IS NULL`, [t.ws]);
  assert.equal(await sqlState(() => make({ product_id: null })), null);
});

test('customers: status list, churn needs a date, dates are ordered, references stay in the tenant', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const stranger = await newUser(db);
  const make = (f = {}) =>
    insert('customers', { workspace_id: t.ws, company_id: t.company, product_id: null, status: 'onboarding', ...f });
  for (const status of ['onboarding', 'active', 'at_risk', 'recovered']) {
    await db.query(`UPDATE crm.customers SET archived_at = now() WHERE workspace_id = $1`, [t.ws]);
    assert.equal(await sqlState(() => make({ status })), null, status);
  }
  assert.equal(await sqlState(() => make({ status: 'bogus' })), '23514');
  assert.equal(await sqlState(() => make({ status: 'churned' })), '23514', 'churned needs cancelled_at');
  assert.equal(await sqlState(() => make({ status: 'churned', cancelled_at: new Date() })), null);
  assert.equal(
    await sqlState(() => make({ contracted_at: '2026-03-01T00:00:00Z', cancelled_at: '2026-02-01T00:00:00Z', archived_at: new Date() })),
    '23514',
    'cancelled before contracted',
  );
  assert.equal(await sqlState(() => make({ owner_id: t.user, archived_at: new Date() })), null);
  assert.equal(await sqlState(() => make({ owner_id: other.user, archived_at: new Date() })), '23503', 'C9: owner of another workspace');
  assert.equal(await sqlState(() => make({ owner_id: stranger, archived_at: new Date() })), '23503', 'C9: user without membership');
  assert.equal(await sqlState(() => make({ company_id: other.company, archived_at: new Date() })), '23503');
  assert.equal(await sqlState(() => make({ product_id: other.product, archived_at: new Date() })), '23503');
});

test('CS-04: a subscription is mirrored once per (integration, external id)', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const second = await insert('integrations', { workspace_id: t.ws, kind: 'besto', name: `Besto ${uid()}` });
  assert.equal(await sqlState(() => sub(t, { external_subscription_id: 'sub_1' })), null);
  assert.equal(await sqlState(() => sub(t, { external_subscription_id: 'sub_1' })), '23505', 'same integration and id');
  assert.equal(await sqlState(() => sub(t, { external_subscription_id: 'sub_1', integration_id: second })), null, 'other integration');
  assert.equal(await sqlState(() => sub(t, { external_subscription_id: ' ' })), '23514');
  assert.equal(await sqlState(() => sub(t, { integration_id: other.integration })), '23503', 'integration of another workspace');
  assert.equal(await sqlState(() => sub(t, { customer_id: other.customer })), '23503', 'customer of another workspace');
  assert.equal(await sqlState(() => sub(t, { plan_id: other.plan })), '23503', 'plan of another workspace');
  assert.equal(await sqlState(() => sub(t, { plan_id: t.plan })), null);
});

test('subscription references: status, cancellation date, period order, mrr and currency', async () => {
  const t = await tenant();
  for (const status of ['trial', 'active', 'past_due', 'paused']) {
    assert.equal(await sqlState(() => sub(t, { status })), null, status);
  }
  assert.equal(await sqlState(() => sub(t, { status: 'bogus' })), '23514');
  assert.equal(await sqlState(() => sub(t, { status: 'cancelled' })), '23514', 'cancelled needs cancelled_at');
  assert.equal(await sqlState(() => sub(t, { status: 'cancelled', cancelled_at: new Date() })), null);
  assert.equal(
    await sqlState(() => sub(t, { current_period_start: '2026-02-01T00:00:00Z', current_period_end: '2026-01-01T00:00:00Z' })),
    '23514',
  );
  assert.equal(await sqlState(() => sub(t, { mrr: -1 })), '23514');
  assert.equal(await sqlState(() => sub(t, { mrr: 99000.5, currency: 'USD' })), null);
  assert.equal(await sqlState(() => sub(t, { currency: 'cop' })), '23514');
  assert.equal(await sqlState(() => sub(t, { currency: 'COPP' })), '22001', 'char(3) rejects longer codes');
  const { rows } = await db.query('SELECT mrr::text, currency FROM crm.subscription_references WHERE workspace_id = $1 AND mrr > 0', [t.ws]);
  assert.deepEqual(rows[0], { mrr: '99000.50', currency: 'USD' });
});

test('CS-12: health score stays between 0 and 100 with a known band', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const h = (f = {}) =>
    insert('health_scores', { workspace_id: t.ws, customer_id: t.customer, score: 80, band: 'healthy', factors: JSON.stringify({ usage: 0.9 }), ...f });
  assert.equal(await sqlState(() => h()), null);
  assert.equal(await sqlState(() => h({ score: 0, band: 'critical' })), null);
  assert.equal(await sqlState(() => h({ score: 100 })), null);
  assert.equal(await sqlState(() => h({ score: -1 })), '23514');
  assert.equal(await sqlState(() => h({ score: 101 })), '23514');
  assert.equal(await sqlState(() => h({ band: 'great' })), '23514');
  assert.equal(await sqlState(() => h({ customer_id: other.customer })), '23503');
});

test('RE-01..04, §5.9: revenue kinds keep commissions and projections out of revenue', async () => {
  const t = await tenant();
  for (const kind of ['billing', 'collection', 'recurring', 'transactional', 'adjustment', 'refund']) {
    assert.equal(await sqlState(() => revenue(t, { kind })), null, kind);
  }
  for (const kind of ['commission', 'projection', 'forecast', 'bogus']) {
    assert.equal(await sqlState(() => revenue(t, { kind })), '23514', kind);
  }
  assert.equal(await sqlState(() => revenue(t, { kind: 'adjustment', amount: -250 })), null, 'adjustments may be negative');
  assert.equal(await sqlState(() => revenue(t, { kind: 'billing', amount: -1 })), '23514');
  assert.equal(await sqlState(() => revenue(t, { kind: 'refund', amount: -1 })), '23514');
  assert.equal(await sqlState(() => revenue(t, { currency: 'cop' })), '23514');
  // unconfirmed (estimated) until confirmed
  const id = await revenue(t);
  const { rows } = await db.query('SELECT confirmed, currency FROM crm.revenue_events WHERE id = $1', [id]);
  assert.deepEqual(rows[0], { confirmed: false, currency: 'COP' });
});

test('§12: revenue events are idempotent per (source integration, external id)', async () => {
  const t = await tenant();
  const second = await insert('integrations', { workspace_id: t.ws, kind: 'besto', name: `Besto ${uid()}` });
  const r = (f = {}) => revenue(t, { source_integration_id: t.integration, external_id: 'inv_1', ...f });
  assert.equal(await sqlState(() => r()), null);
  assert.equal(await sqlState(() => r()), '23505', 'same source and external id');
  assert.equal(await sqlState(() => r({ source_integration_id: second })), null, 'other source');
  assert.equal(await sqlState(() => r({ external_id: 'inv_2' })), null);
  // no external id: repeated rows are fine
  assert.equal(await sqlState(() => revenue(t, { source_integration_id: t.integration })), null);
  assert.equal(await sqlState(() => revenue(t, { source_integration_id: t.integration })), null);
  assert.equal(await sqlState(() => revenue(t)), null);
  // an external id needs its source, and a blank one is rejected
  assert.equal(await sqlState(() => revenue(t, { external_id: 'inv_9' })), '23514');
  assert.equal(await sqlState(() => r({ external_id: '  ' })), '23514');
});

test('revenue events: product/plan match, tenant-safe references and seller membership', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const otherProduct = await insert('products', { workspace_id: t.ws, code: `P-${uid()}`, name: 'Otro' });
  assert.equal(await sqlState(() => revenue(t, { product_id: t.product, plan_id: t.plan })), null);
  assert.equal(await sqlState(() => revenue(t, { plan_id: t.plan })), '23514', 'a plan needs its product');
  assert.equal(await sqlState(() => revenue(t, { product_id: otherProduct, plan_id: t.plan })), '23503', 'plan of another product');
  assert.equal(await sqlState(() => revenue(t, { product_id: other.product })), '23503');
  for (const [col, value] of [
    ['customer_id', other.customer], ['company_id', other.company], ['deal_id', other.deal], ['source_integration_id', other.integration],
  ]) {
    assert.equal(await sqlState(() => revenue(t, { [col]: value })), '23503', `${col} of another workspace`);
  }
  assert.equal(await sqlState(() => revenue(t, { seller_id: t.user })), null);
  assert.equal(await sqlState(() => revenue(t, { seller_id: other.user })), '23503', 'C9');
  assert.equal(
    await sqlState(() => revenue(t, { customer_id: t.customer, company_id: t.company, deal_id: t.deal, source_integration_id: t.integration })),
    null,
  );
});

test('RE-05: commission status flow, approval consistency and frozen final states', async () => {
  const t = await tenant();
  const approver = await newUser(db);
  await newMember(db, { workspaceId: t.ws, userId: approver });
  const set = (id, sql, ...args) => db.query(`UPDATE crm.commissions SET ${sql} WHERE id = $1`, [id, ...args]);

  // inserting
  assert.equal(await sqlState(() => commission(t, { status: 'approved' })), '23514', 'approved needs approver and date');
  assert.equal(await sqlState(() => commission(t, { status: 'approved', approved_by: approver })), '23514');
  assert.equal(await sqlState(() => commission(t, { status: 'approved', approved_by: approver, approved_at: new Date() })), null);
  assert.equal(await sqlState(() => commission(t, { status: 'paid', approved_by: approver, approved_at: new Date() })), '23514', 'paid needs paid_at');
  assert.equal(await sqlState(() => commission(t, { paid_at: new Date() })), '23514', 'paid_at only for paid');
  assert.equal(await sqlState(() => commission(t, { status: 'bogus' })), '23514');

  // calculated -> paid is not allowed; calculated -> approved -> paid is
  const c = await commission(t);
  assert.equal(await sqlState(() => set(c, `status = 'paid', paid_at = now()`)), '23514', 'cannot skip approval');
  assert.equal(await sqlState(() => set(c, `status = 'approved'`)), '23514', 'approval stamp missing');
  assert.equal(await sqlState(() => set(c, `status = 'approved', approved_by = $2, approved_at = now()`, approver)), null);
  assert.equal(await sqlState(() => set(c, `status = 'calculated'`)), '23514', 'cannot go back');
  assert.equal(await sqlState(() => set(c, `status = 'paid', paid_at = now()`)), null);
  // paid is final
  assert.equal(await sqlState(() => set(c, `status = 'void', paid_at = NULL`)), '23514');
  assert.equal(await sqlState(() => set(c, `amount = 1`)), '23514', 'paid rows are frozen');
  // void is final
  const v = await commission(t);
  assert.equal(await sqlState(() => set(v, `status = 'void'`)), null);
  assert.equal(await sqlState(() => set(v, `status = 'calculated'`)), '23514');
  assert.equal(await sqlState(() => set(v, `amount = 5`)), '23514');
  // an approved commission may be voided; a calculated one may still be edited
  const a = await commission(t);
  assert.equal(await sqlState(() => set(a, `amount = 120`)), null);
  assert.equal(await sqlState(() => set(a, `status = 'approved', approved_by = $2, approved_at = now()`, approver)), null);
  assert.equal(await sqlState(() => set(a, `status = 'void'`)), null);
});

test('commissions: source, money checks, period format, rule and member references', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const stranger = await newUser(db);
  assert.equal(await sqlState(() => commission(t, { deal_id: null })), '23514', 'needs a deal or a revenue event');
  const ev = await revenue(t, { deal_id: t.deal, seller_id: t.user });
  assert.equal(await sqlState(() => commission(t, { deal_id: null, revenue_event_id: ev })), null);
  assert.equal(await sqlState(() => commission(t, { rate_pct: 100.01 })), '23514');
  assert.equal(await sqlState(() => commission(t, { rate_pct: -1 })), '23514');
  assert.equal(await sqlState(() => commission(t, { rate_pct: null })), null, 'fixed-amount commission');
  assert.equal(await sqlState(() => commission(t, { amount: -1 })), '23514');
  assert.equal(await sqlState(() => commission(t, { base_amount: -1 })), '23514');
  assert.equal(await sqlState(() => commission(t, { currency: 'co' })), '23514');
  assert.equal(await sqlState(() => commission(t, { period: '2026-05' })), null);
  assert.equal(await sqlState(() => commission(t, { period: '2026-13' })), '23514');
  assert.equal(await sqlState(() => commission(t, { period: 'mayo' })), '23514');
  // C9
  assert.equal(await sqlState(() => commission(t, { seller_id: other.user })), '23503');
  assert.equal(await sqlState(() => commission(t, { seller_id: stranger })), '23503');
  assert.equal(await sqlState(() => commission(t, { seller_id: null })), '23502');
  assert.equal(await sqlState(() => commission(t, { deal_id: other.deal })), '23503');
  assert.equal(await sqlState(async () => commission(t, { deal_id: null, revenue_event_id: await revenue(other) })), '23503');
  // commission rule of the same workspace only
  const rule = await insert('commission_rules', { workspace_id: t.ws, rate_pct: 5 });
  const foreignRule = await insert('commission_rules', { workspace_id: other.ws, rate_pct: 5 });
  assert.equal(await sqlState(() => commission(t, { rule_id: rule })), null);
  assert.equal(await sqlState(() => commission(t, { rule_id: foreignRule })), '23503');
});

test('commissions: the same rule pays a seller once per revenue event (void ones do not count)', async () => {
  const t = await tenant();
  const ev = await revenue(t);
  const rule = await insert('commission_rules', { workspace_id: t.ws, rate_pct: 5 });
  const c = (f = {}) => commission(t, { deal_id: null, revenue_event_id: ev, rule_id: rule, ...f });
  const first = await c();
  assert.equal(await sqlState(() => c()), '23505');
  assert.equal(await sqlState(() => c({ rule_id: null })), null, 'another rule (none) is another commission');
  assert.equal(await sqlState(() => c({ rule_id: null })), '23505');
  await db.query(`UPDATE crm.commissions SET status = 'void' WHERE id = $1`, [first]);
  assert.equal(await sqlState(() => c()), null, 'a void commission frees the slot');
});

test('RE-07, §5.1: sales goal scope decides team/user and the period is ordered', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const team = await insert('teams', { workspace_id: t.ws, name: `Equipo ${uid()}` });
  const foreignTeam = await insert('teams', { workspace_id: other.ws, name: `Equipo ${uid()}` });
  const g = (f = {}) => goal(t, { period_start: '2026-02-01', period_end: '2026-02-28', ...f });
  // workspace scope: no team, no user
  assert.equal(await sqlState(() => goal(t)), null);
  assert.equal(await sqlState(() => g({ team_id: team })), '23514');
  assert.equal(await sqlState(() => g({ user_id: t.user })), '23514');
  // team scope
  assert.equal(await sqlState(() => g({ scope: 'team' })), '23514', 'team without team_id');
  assert.equal(await sqlState(() => g({ scope: 'team', team_id: team, user_id: t.user })), '23514', 'team with user');
  assert.equal(await sqlState(() => g({ scope: 'team', team_id: team })), null);
  // user scope
  assert.equal(await sqlState(() => g({ scope: 'user' })), '23514', 'user without user_id');
  assert.equal(await sqlState(() => g({ scope: 'user', user_id: t.user, team_id: team })), '23514', 'user with team');
  assert.equal(await sqlState(() => g({ scope: 'user', user_id: t.user })), null);
  assert.equal(await sqlState(() => g({ scope: 'planet' })), '23514');
  // tenant safety
  assert.equal(await sqlState(() => g({ scope: 'team', team_id: foreignTeam, metric: 'demos' })), '23503');
  assert.equal(await sqlState(() => g({ scope: 'user', user_id: other.user, metric: 'demos' })), '23503', 'C9');
  assert.equal(await sqlState(() => g({ product_id: other.product, metric: 'demos' })), '23503');
  // period
  assert.equal(await sqlState(() => goal(t, { period_start: '2026-03-10', period_end: '2026-03-09', metric: 'demos' })), '23514');
  assert.equal(await sqlState(() => goal(t, { period_start: '2026-03-10', period_end: '2026-03-10', metric: 'demos' })), null, 'one-day goal');
  // metric, target and currency
  assert.equal(await sqlState(() => g({ metric: 'bogus' })), '23514');
  assert.equal(await sqlState(() => g({ metric: 'new_customers', target: -1 })), '23514');
  assert.equal(await sqlState(() => g({ metric: 'new_customers', currency: 'cop' })), '23514');
});

test('sales goals: one live goal per target, metric and period', async () => {
  const t = await tenant();
  assert.equal(await sqlState(() => goal(t)), null);
  assert.equal(await sqlState(() => goal(t)), '23505', 'same workspace goal');
  assert.equal(await sqlState(() => goal(t, { metric: 'deals_won' })), null, 'another metric');
  assert.equal(await sqlState(() => goal(t, { product_id: t.product })), null, 'a product goal is another target');
  assert.equal(await sqlState(() => goal(t, { scope: 'user', user_id: t.user })), null);
  assert.equal(await sqlState(() => goal(t, { scope: 'user', user_id: t.user })), '23505');
  await db.query(`UPDATE crm.sales_goals SET archived_at = now() WHERE workspace_id = $1 AND scope = 'workspace' AND metric = 'revenue'`, [t.ws]);
  assert.equal(await sqlState(() => goal(t)), null, 'archiving frees the slot');
});

test('§9: capacity plans are estimates by default and rates stay between 0 and 100', async () => {
  const t = await tenant();
  const id = await plan(t, { target_sales: 40, close_rate: 25.5, demo_rate: 60, contact_rate: 80, sellers: 3, working_days: 22, hours_per_day: 7.5 });
  const { rows } = await db.query('SELECT is_estimate, results, close_rate::text AS close_rate FROM crm.capacity_plans WHERE id = $1', [id]);
  assert.deepEqual(rows[0], { is_estimate: true, results: {}, close_rate: '25.50' });
  for (const col of ['close_rate', 'demo_rate', 'contact_rate']) {
    assert.equal(await sqlState(() => plan(t, { [col]: 100 })), null, `${col} = 100`);
    assert.equal(await sqlState(() => plan(t, { [col]: 0 })), null, `${col} = 0`);
    assert.equal(await sqlState(() => plan(t, { [col]: 100.01 })), '23514', `${col} > 100`);
    assert.equal(await sqlState(() => plan(t, { [col]: -1 })), '23514', `${col} < 0`);
  }
  assert.equal(await sqlState(() => plan(t, { name: ' ' })), '23514');
  assert.equal(await sqlState(() => plan(t, { target_sales: -1 })), '23514');
  assert.equal(await sqlState(() => plan(t, { sellers: -1 })), '23514');
  assert.equal(await sqlState(() => plan(t, { working_days: 400 })), '23514');
  assert.equal(await sqlState(() => plan(t, { hours_per_day: 0 })), '23514');
  assert.equal(await sqlState(() => plan(t, { hours_per_day: 25 })), '23514');
  assert.equal(await sqlState(() => plan(t, { is_estimate: false })), null, 'a measured plan is allowed but explicit');
});
