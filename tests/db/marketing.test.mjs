import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDb, newWorkspace, newMember, newUser, sqlState } from './helpers.mjs';

let db;

before(async () => {
  db = await createDb({ only: ['core', 'integrations', 'catalog', 'sales', 'marketing'] });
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

// A workspace with a member, a company, a person, a lead, a deal, an integration and a campaign.
async function tenant(name = 'Marketing') {
  const ws = await newWorkspace(db, name, { seed: true });
  const user = await newUser(db);
  await newMember(db, { workspaceId: ws, userId: user });
  const company = await insert('companies', { workspace_id: ws, legal_name: `Empresa ${uid()} SAS` });
  const person = await insert('people', { workspace_id: ws, full_name: `Persona ${uid()}` });
  const lead = await insert('leads', { workspace_id: ws, person_id: person, next_action: 'Llamar' });
  const pipeline = await insert('pipelines', { workspace_id: ws, name: 'Ventas' });
  const stage = await insert('pipeline_stages', { workspace_id: ws, pipeline_id: pipeline, name: 'Nuevo', position: 0 });
  const deal = await insert('deals', { workspace_id: ws, title: 'Trato', pipeline_id: pipeline, stage_id: stage, company_id: company });
  const integration = await insert('integrations', { workspace_id: ws, kind: 'meta_ads', name: `Meta ${uid()}` });
  const campaign = await insert('campaigns', { workspace_id: ws, name: `Campana ${uid()}`, channel: 'meta_ads' });
  return { ws, user, company, person, lead, deal, integration, campaign };
}

const MY_TABLES = ['campaigns', 'campaign_costs', 'attributions', 'referrals', 'qr_codes', 'lead_forms'];

const campaign = (t, f = {}) => insert('campaigns', { workspace_id: t.ws, name: `Campana ${uid()}`, ...f });
const cost = (t, f = {}) =>
  insert('campaign_costs', { workspace_id: t.ws, campaign_id: t.campaign, cost_date: '2026-04-01', amount: 150000, ...f });
const attribution = (t, f = {}) => insert('attributions', { workspace_id: t.ws, campaign_id: t.campaign, lead_id: t.lead, ...f });
const referral = (t, f = {}) =>
  insert('referrals', { workspace_id: t.ws, referrer_person_id: t.person, referred_lead_id: t.lead, code: `REF-${uid()}`, ...f });
const qr = (t, f = {}) =>
  insert('qr_codes', { workspace_id: t.ws, user_id: t.user, code: `QR-${uid()}`, target_url: 'https://crm.example/q', ...f });
const form = (t, f = {}) => insert('lead_forms', { workspace_id: t.ws, name: 'Contacto', slug: `contacto-${uid()}`, ...f });

test('marketing tables exist with a PRD comment', async () => {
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
  assert.ok(mine.length >= 12, `expected many FKs on the new tables, got ${mine.length}`);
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

test('MK-01, MK-02: campaign channel, status, budget and dates', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  for (const channel of ['meta_ads', 'google_ads', 'email', 'whatsapp', 'influencer', 'referral', 'event', 'organic', 'qr', 'other']) {
    assert.equal(await sqlState(() => campaign(t, { channel })), null, channel);
  }
  assert.equal(await sqlState(() => campaign(t, { channel: 'tv' })), '23514');
  for (const status of ['draft', 'active', 'paused', 'finished']) {
    assert.equal(await sqlState(() => campaign(t, { status })), null, status);
  }
  assert.equal(await sqlState(() => campaign(t, { status: 'archived' })), '23514');
  assert.equal(await sqlState(() => campaign(t, { name: '  ' })), '23514');
  assert.equal(await sqlState(() => campaign(t, { budget: 0 })), null);
  assert.equal(await sqlState(() => campaign(t, { budget: -1 })), '23514');
  assert.equal(await sqlState(() => campaign(t, { currency: 'cop' })), '23514');
  assert.equal(await sqlState(() => campaign(t, { starts_on: '2026-05-10', ends_on: '2026-05-09' })), '23514');
  assert.equal(await sqlState(() => campaign(t, { starts_on: '2026-05-10', ends_on: '2026-05-10' })), null, 'one-day campaign');
  assert.equal(await sqlState(() => campaign(t, { starts_on: '2026-05-10' })), null, 'open ended');
  assert.equal(await sqlState(() => campaign(t, { owner_id: t.user, utm_source: 'meta', utm_medium: 'cpc', utm_campaign: 'abril' })), null);
  assert.equal(await sqlState(() => campaign(t, { owner_id: other.user })), '23503', 'C9: owner of another workspace');
  assert.equal(await sqlState(async () => campaign(t, { owner_id: await newUser(db) })), '23503', 'C9: user without membership');
});

test('MK-03, MK-04: one cost row per (campaign, day, source) with a NULL source counted as one value', async () => {
  const t = await tenant();
  const second = await insert('integrations', { workspace_id: t.ws, kind: 'google_ads', name: `Google ${uid()}` });
  // manual cost (no source)
  assert.equal(await sqlState(() => cost(t)), null);
  assert.equal(await sqlState(() => cost(t)), '23505', 'two manual costs for the same day');
  assert.equal(await sqlState(() => cost(t, { cost_date: '2026-04-02' })), null, 'another day');
  // ad platform source
  assert.equal(await sqlState(() => cost(t, { source_integration_id: t.integration })), null, 'manual and synced coexist');
  assert.equal(await sqlState(() => cost(t, { source_integration_id: t.integration })), '23505');
  assert.equal(await sqlState(() => cost(t, { source_integration_id: second })), null, 'another source');
  // another campaign is independent
  const c2 = await campaign(t);
  assert.equal(await sqlState(() => cost(t, { campaign_id: c2 })), null);
});

test('campaign costs: amounts, clicks vs impressions, currency and tenant references', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => cost(t, { cost_date: '2026-06-01', amount: 0 })), null);
  assert.equal(await sqlState(() => cost(t, { cost_date: '2026-06-02', amount: -1 })), '23514');
  assert.equal(await sqlState(() => cost(t, { cost_date: '2026-06-03', currency: 'usd', amount: 5 })), '23514');
  assert.equal(await sqlState(() => cost(t, { cost_date: '2026-06-04', impressions: 1000, clicks: 40 })), null);
  assert.equal(await sqlState(() => cost(t, { cost_date: '2026-06-05', impressions: 10, clicks: 40 })), '23514', 'more clicks than impressions');
  assert.equal(await sqlState(() => cost(t, { cost_date: '2026-06-06', impressions: -1 })), '23514');
  assert.equal(await sqlState(() => cost(t, { cost_date: '2026-06-07', clicks: -1 })), '23514');
  assert.equal(await sqlState(() => cost(t, { cost_date: '2026-06-08', campaign_id: other.campaign })), '23503');
  assert.equal(await sqlState(() => cost(t, { cost_date: '2026-06-09', source_integration_id: other.integration })), '23503');
  const { rows } = await db.query(
    `SELECT amount::text FROM crm.campaign_costs WHERE workspace_id = $1 AND cost_date = '2026-06-04'`, [t.ws],
  );
  assert.equal(rows[0].amount, '150000.00');
});

test('MK-14: an attribution needs a lead or a deal, a model and a 0-100 weight', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => attribution(t, { lead_id: null })), '23514', 'needs a lead or a deal');
  assert.equal(await sqlState(() => attribution(t, { lead_id: null, deal_id: t.deal })), null, 'deal only');
  assert.equal(await sqlState(() => attribution(t, { deal_id: t.deal, model: 'first_touch' })), null, 'lead and deal');
  for (const model of ['linear', 'last_touch']) {
    assert.equal(await sqlState(() => attribution(t, { model, weight: 50 })), null, model);
  }
  assert.equal(await sqlState(() => attribution(t, { model: 'markov' })), '23514');
  assert.equal(await sqlState(() => attribution(t, { model: 'linear', weight: 100.01 })), '23514');
  assert.equal(await sqlState(() => attribution(t, { model: 'linear', weight: -1 })), '23514');
  assert.equal(await sqlState(() => attribution(t, { campaign_id: other.campaign })), '23503');
  assert.equal(await sqlState(() => attribution(t, { lead_id: other.lead })), '23503');
  assert.equal(await sqlState(() => attribution(t, { lead_id: null, deal_id: other.deal })), '23503');
});

test('attributions: a campaign is credited once per subject and model', async () => {
  const t = await tenant();
  assert.equal(await sqlState(() => attribution(t, { model: 'last_touch' })), null);
  assert.equal(await sqlState(() => attribution(t, { model: 'last_touch' })), '23505');
  assert.equal(await sqlState(() => attribution(t, { model: 'first_touch' })), null, 'another model');
  assert.equal(await sqlState(async () => attribution(t, { model: 'last_touch', campaign_id: await campaign(t) })), null, 'another campaign');
  assert.equal(await sqlState(() => attribution(t, { model: 'last_touch', lead_id: null, deal_id: t.deal })), null, 'deal subject');
  assert.equal(await sqlState(() => attribution(t, { model: 'last_touch', lead_id: null, deal_id: t.deal })), '23505');
});

test('MK-08: referral code is unique per workspace; status, reward and references are checked', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => referral(t, { code: 'AMIGO-1' })), null);
  assert.equal(await sqlState(() => referral(t, { code: 'AMIGO-1' })), '23505', 'same workspace');
  assert.equal(await sqlState(() => referral(other, { code: 'AMIGO-1' })), null, 'other workspace');
  assert.equal(await sqlState(() => referral(t, { code: ' ' })), '23514');
  assert.equal(await sqlState(() => referral(t, { code: null })), '23502');
  for (const status of ['pending', 'qualified', 'converted', 'rewarded', 'rejected']) {
    assert.equal(await sqlState(() => referral(t, { status })), null, status);
  }
  assert.equal(await sqlState(() => referral(t, { status: 'paid' })), '23514');
  assert.equal(await sqlState(() => referral(t, { reward_amount: -1 })), '23514');
  assert.equal(await sqlState(() => referral(t, { reward_amount: 50000, currency: 'COP' })), null);
  assert.equal(await sqlState(() => referral(t, { currency: 'cop' })), '23514');
  assert.equal(await sqlState(() => referral(t, { referred_lead_id: null })), '23502');
  assert.equal(await sqlState(() => referral(t, { referred_lead_id: other.lead })), '23503');
  assert.equal(await sqlState(() => referral(t, { referrer_person_id: other.person })), '23503');
  assert.equal(await sqlState(() => referral(t, { referrer_person_id: null, referrer_company_id: t.company })), null);
  assert.equal(await sqlState(() => referral(t, { referrer_person_id: null, referrer_company_id: other.company })), '23503');
});

test('MK-09: QR code is unique per workspace and belongs to a workspace member', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => qr(t, { code: 'QR-A' })), null);
  assert.equal(await sqlState(() => qr(t, { code: 'QR-A' })), '23505');
  assert.equal(await sqlState(() => qr(other, { code: 'QR-A' })), null, 'other workspace');
  assert.equal(await sqlState(() => qr(t, { code: '' })), '23514');
  assert.equal(await sqlState(() => qr(t, { target_url: 'ftp://x' })), '23514');
  assert.equal(await sqlState(() => qr(t, { target_url: 'not a url' })), '23514');
  assert.equal(await sqlState(() => qr(t, { scans: -1 })), '23514');
  assert.equal(await sqlState(() => qr(t, { scans: 12, campaign_id: t.campaign })), null);
  assert.equal(await sqlState(() => qr(t, { user_id: null })), '23502');
  assert.equal(await sqlState(() => qr(t, { user_id: other.user })), '23503', 'C9');
  assert.equal(await sqlState(async () => qr(t, { user_id: await newUser(db) })), '23503', 'C9: user without membership');
  assert.equal(await sqlState(() => qr(t, { campaign_id: other.campaign })), '23503');
  const { rows } = await db.query(`SELECT scans, active FROM crm.qr_codes WHERE workspace_id = $1 AND code = 'QR-A'`, [t.ws]);
  assert.deepEqual(rows[0], { scans: 0, active: true });
});

test('MK-05: lead form slug is unique per workspace, fields are a JSON array', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => form(t, { slug: 'contacto' })), null);
  assert.equal(await sqlState(() => form(t, { slug: 'contacto' })), '23505');
  assert.equal(await sqlState(() => form(other, { slug: 'contacto' })), null, 'other workspace');
  assert.equal(await sqlState(() => form(t, { slug: 'Con Tacto' })), '23514', 'slug format');
  assert.equal(await sqlState(() => form(t, { slug: '-x' })), '23514');
  assert.equal(await sqlState(() => form(t, { name: ' ' })), '23514');
  assert.equal(await sqlState(() => form(t, { fields: JSON.stringify([{ key: 'email', required: true }]) })), null);
  assert.equal(await sqlState(() => form(t, { fields: JSON.stringify({ key: 'email' }) })), '23514', 'fields must be an array');
  assert.equal(await sqlState(() => form(t, { submissions: -1 })), '23514');
  assert.equal(await sqlState(() => form(t, { campaign_id: t.campaign })), null);
  assert.equal(await sqlState(() => form(t, { campaign_id: other.campaign })), '23503');
  const { rows } = await db.query(`SELECT fields, active, submissions FROM crm.lead_forms WHERE workspace_id = $1 AND slug = 'contacto'`, [t.ws]);
  assert.deepEqual(rows[0], { fields: [], active: true, submissions: 0 });
});

test('optional campaign links are cleared when the campaign is removed; owned costs go with it', async () => {
  const t = await tenant();
  const c = await campaign(t);
  const q = await qr(t, { campaign_id: c });
  const f = await form(t, { campaign_id: c });
  await cost(t, { campaign_id: c });
  assert.equal(await sqlState(() => attribution(t, { campaign_id: c })), null);
  assert.ok(['23001', '23503'].includes(await sqlState(() => db.query('DELETE FROM crm.campaigns WHERE id = $1', [c]))), 'attributed campaigns cannot be deleted');
  await db.query('DELETE FROM crm.attributions WHERE campaign_id = $1', [c]);
  await db.query('DELETE FROM crm.campaigns WHERE id = $1', [c]);
  const links = await db.query(`SELECT (SELECT campaign_id FROM crm.qr_codes WHERE id = $1) AS qr, (SELECT campaign_id FROM crm.lead_forms WHERE id = $2) AS form`, [q, f]);
  assert.deepEqual(links.rows[0], { qr: null, form: null });
  const left = await db.query('SELECT count(*)::int AS n FROM crm.campaign_costs WHERE campaign_id = $1', [c]);
  assert.equal(left.rows[0].n, 0);
});
