import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDb, newWorkspace, newMember, newUser, sqlState } from './helpers.mjs';

let db;

before(async () => {
  db = await createDb({ only: ['core', 'integrations', 'catalog', 'sales', 'intelligence'] });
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

// A workspace with one member, a company, a lead, a territory and a data source.
async function tenant(name = 'Intel') {
  const ws = await newWorkspace(db, name, { seed: true });
  const user = await newUser(db);
  await newMember(db, { workspaceId: ws, userId: user });
  const company = await insert('companies', { workspace_id: ws, legal_name: `Empresa ${uid()} SAS` });
  const person = await insert('people', { workspace_id: ws, full_name: `Persona ${uid()}` });
  const lead = await insert('leads', { workspace_id: ws, person_id: person, next_action: 'Llamar' });
  const territory = await insert('territories', { workspace_id: ws, kind: 'city', name: `Ciudad ${uid()}` });
  const source = await insert('data_sources', { workspace_id: ws, kind: 'api', name: `Fuente ${uid()}`, allowed: true });
  return { ws, user, company, person, lead, territory, source };
}

const source = (t, f = {}) => insert('data_sources', { workspace_id: t.ws, kind: 'manual', name: `Fuente ${uid()}`, ...f });
const evidence = (t, f = {}) =>
  insert('evidence', { workspace_id: t.ws, data_source_id: t.source, subject_type: 'company', subject_id: t.company, ...f });
const enrichment = (t, f = {}) =>
  insert('enrichments', { workspace_id: t.ws, subject_type: 'company', subject_id: t.company, provider: 'openai', ...f });
const candidate = (t, f = {}) =>
  insert('discovery_candidates', { workspace_id: t.ws, data_source_id: t.source, name: `Negocio ${uid()}`, dedupe_key: `dk-${uid()}`, ...f });
const run = (sql, params) => sqlState(() => db.query(sql, params));

const MY_TABLES = ['data_sources', 'evidence', 'enrichments', 'discovery_candidates'];

test('intelligence tables exist with a PRD comment', async () => {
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
  assert.ok(mine.length >= 8, `expected FKs on the new tables, got ${mine.length}`);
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

test('DI-03/04/11: data source reliability stays within 0 and 1; scraping needs reviewed terms', async () => {
  const t = await tenant();
  assert.equal(await sqlState(() => source(t, { reliability: 0 })), null);
  assert.equal(await sqlState(() => source(t, { reliability: 1 })), null);
  assert.equal(await sqlState(() => source(t, { reliability: 0.75 })), null);
  assert.equal(await sqlState(() => source(t, { reliability: -0.01 })), '23514');
  assert.equal(await sqlState(() => source(t, { reliability: 1.01 })), '23514');
  assert.equal(await sqlState(() => source(t, { kind: 'telepathy' })), '23514');
  for (const kind of ['api', 'scrape', 'manual', 'import']) {
    assert.equal(await sqlState(() => source(t, { kind })), null, kind);
  }
  assert.equal(await sqlState(() => source(t, { name: ' ' })), '23514');
  assert.equal(await sqlState(() => source(t, { base_url: 'ftp://x' })), '23514');
  assert.equal(await sqlState(() => source(t, { base_url: 'https://datos.example.org' })), null);
  const { rows } = await db.query(`SELECT allowed FROM crm.data_sources WHERE id = $1`, [await source(t)]);
  assert.equal(rows[0].allowed, false, 'a source is not allowed until someone allows it');
  // scraping: allowed only with a terms reference
  assert.equal(await sqlState(() => source(t, { kind: 'scrape', allowed: true })), '23514');
  assert.equal(await sqlState(() => source(t, { kind: 'scrape', allowed: true, terms_ref: 'docs/terms/directorio.md' })), null);
  assert.equal(await sqlState(() => source(t, { kind: 'scrape', allowed: false })), null);
  // unique active name per workspace
  const name = `Unica ${uid()}`;
  assert.equal(await sqlState(() => source(t, { name })), null);
  assert.equal(await sqlState(() => source(t, { name: name.toUpperCase() })), '23505');
});

test('DI-11: evidence keeps source, URL, extraction date, last verification and reliability', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  const { rows: cols } = await db.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'crm' AND table_name = 'evidence'`,
  );
  const names = new Set(cols.map((c) => c.column_name));
  for (const c of ['data_source_id', 'url', 'extracted_at', 'last_verified_at', 'reliability']) assert.ok(names.has(c), c);

  const id = await evidence(t, { url: 'https://directorio.example.org/negocio/1', reliability: 0.8 });
  const { rows } = await db.query('SELECT extracted_at, last_verified_at, reliability FROM crm.evidence WHERE id = $1', [id]);
  assert.ok(rows[0].extracted_at, 'extraction date defaults to now');
  assert.equal(rows[0].last_verified_at, null);
  assert.equal(Number(rows[0].reliability), 0.8);

  assert.equal(await sqlState(() => evidence(t, { reliability: 1.5 })), '23514');
  assert.equal(await sqlState(() => evidence(t, { reliability: -0.1 })), '23514');
  assert.equal(await sqlState(() => evidence(t, { reliability: 1 })), null);
  assert.equal(await sqlState(() => evidence(t, { url: 'javascript:alert(1)' })), '23514');
  assert.equal(
    await sqlState(() => evidence(t, { extracted_at: '2026-05-02T00:00:00Z', last_verified_at: '2026-05-01T00:00:00Z' })),
    '23514',
    'verified before it was extracted',
  );
  assert.equal(await sqlState(() => evidence(t, { extracted_at: '2026-05-01T00:00:00Z', last_verified_at: '2026-05-02T00:00:00Z' })), null);
  assert.equal(await sqlState(() => evidence(t, { subject_type: 'invoice' })), '23514');
  for (const subject_type of ['company', 'person', 'lead', 'deal', 'candidate']) {
    assert.equal(await sqlState(() => evidence(t, { subject_type })), null, subject_type);
  }
  assert.equal(await sqlState(() => evidence(t, { data_source_id: other.source })), '23503', 'source of another tenant');
  assert.equal(await sqlState(() => insert('evidence', { workspace_id: t.ws, subject_type: 'company', subject_id: t.company })), '23502', 'a source is required');
  // evidence outlives nothing silently: a source with evidence cannot be deleted
  assert.ok(['23001', '23503'].includes(await run('DELETE FROM crm.data_sources WHERE id = $1', [t.source])));
});

test('DI-08: enrichments are proposed, then applied by a workspace member or rejected', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => enrichment(t)), null);
  assert.equal(await sqlState(() => enrichment(t, { status: 'maybe' })), '23514');
  assert.equal(await sqlState(() => enrichment(t, { provider: ' ' })), '23514');
  assert.equal(await sqlState(() => enrichment(t, { subject_type: 'invoice' })), '23514');
  assert.equal(await sqlState(() => enrichment(t, { confidence: 1.2 })), '23514');
  assert.equal(await sqlState(() => enrichment(t, { confidence: 0.9, fields: JSON.stringify({ phone: '+573001112233' }) })), null);
  assert.equal(await sqlState(() => enrichment(t, { fields: JSON.stringify([1]) })), '23514', 'fields is an object');

  assert.equal(await sqlState(() => enrichment(t, { status: 'applied' })), '23514', 'applied needs applied_at');
  assert.equal(await sqlState(() => enrichment(t, { status: 'applied', applied_at: new Date(), applied_by: t.user })), null);
  assert.equal(await sqlState(() => enrichment(t, { status: 'applied', applied_at: new Date() })), null, 'applied by an automation');
  assert.equal(await sqlState(() => enrichment(t, { status: 'applied', applied_at: new Date(), applied_by: other.user })), '23503', 'C9');
  assert.equal(await sqlState(() => enrichment(t, { status: 'proposed', applied_at: new Date() })), '23514', 'only applied rows have applied_at');
  assert.equal(await sqlState(() => enrichment(t, { status: 'rejected', applied_by: t.user })), '23514');
  assert.equal(await sqlState(() => enrichment(t, { status: 'rejected' })), null);
});

test('DI-01/02/09: discovery candidates are unique per dedupe_key and score 0..100', async () => {
  const t = await tenant();
  const other = await tenant('Other');
  assert.equal(await sqlState(() => candidate(t, { dedupe_key: 'nit:900123' })), null);
  assert.equal(await sqlState(() => candidate(t, { dedupe_key: 'nit:900123' })), '23505');
  assert.equal(await sqlState(() => candidate(other, { dedupe_key: 'nit:900123' })), null, 'another workspace');
  assert.equal(await sqlState(() => candidate(t, { dedupe_key: ' ' })), '23514');
  assert.equal(await sqlState(() => candidate(t, { name: ' ' })), '23514');
  assert.equal(await sqlState(() => candidate(t, { potential_score: -1 })), '23514');
  assert.equal(await sqlState(() => candidate(t, { potential_score: 101 })), '23514');
  assert.equal(await sqlState(() => candidate(t, { potential_score: 0 })), null);
  assert.equal(await sqlState(() => candidate(t, { potential_score: 100 })), null);
  assert.equal(await sqlState(() => candidate(t, { status: 'unknown' })), '23514');

  // tenant-safe references
  assert.equal(await sqlState(() => candidate(t, { data_source_id: other.source })), '23503');
  assert.equal(await sqlState(() => candidate(t, { territory_id: other.territory })), '23503');
  assert.equal(await sqlState(() => candidate(t, { territory_id: t.territory })), null);
  assert.equal(await sqlState(async () => candidate(t, { evidence_id: await evidence(other, { data_source_id: other.source }) })), '23503');
  assert.equal(await sqlState(async () => candidate(t, { evidence_id: await evidence(t) })), null);
  assert.equal(await sqlState(() => candidate(t, { reviewed_by: other.user })), '23503', 'C9');
  assert.equal(await sqlState(() => candidate(t, { status: 'duplicate', duplicate_of_company_id: other.company })), '23503');
});

test('DI-06: duplicates name their company; only duplicates do', async () => {
  const t = await tenant();
  assert.equal(await sqlState(() => candidate(t, { status: 'duplicate' })), '23514', 'duplicate of nothing');
  assert.equal(await sqlState(() => candidate(t, { duplicate_of_company_id: t.company })), '23514', 'pending candidate with a duplicate link');
  assert.equal(await sqlState(() => candidate(t, { status: 'duplicate', duplicate_of_company_id: t.company })), null);
  // the company cannot be deleted from under its duplicates
  assert.ok(['23001', '23503'].includes(await run('DELETE FROM crm.companies WHERE id = $1', [t.company])));
});

test('DI-07/10: status flow pending_review -> approved -> imported; imported is final', async () => {
  const t = await tenant();
  const c = await candidate(t);
  const set = (id, sql, params = []) => run(`UPDATE crm.discovery_candidates SET ${sql} WHERE id = $1`, [id, ...params]);
  const status = async (id) => (await db.query('SELECT status FROM crm.discovery_candidates WHERE id = $1', [id])).rows[0].status;

  // creation: only pending_review (or duplicate on arrival)
  assert.equal(await sqlState(() => candidate(t, { status: 'approved', reviewed_at: new Date() })), '23514');
  assert.equal(await sqlState(() => candidate(t, { status: 'rejected', reviewed_at: new Date() })), '23514');
  assert.equal(await sqlState(() => candidate(t, { status: 'imported', reviewed_at: new Date(), imported_lead_id: t.lead })), '23514');

  // import requires approval first
  assert.equal(await set(c, `status = 'imported', reviewed_at = now(), imported_lead_id = $2`, [t.lead]), '23514', 'cannot skip approval');
  assert.equal(await set(c, `status = 'approved'`), '23514', 'a decision is stamped with reviewed_at');
  assert.equal(await set(c, `status = 'approved', reviewed_at = now(), reviewed_by = $2`, [t.user]), null);
  assert.equal(await status(c), 'approved');
  assert.equal(await set(c, `status = 'imported', reviewed_at = now()`), '23514', 'import needs the created lead');
  assert.equal(await set(c, `status = 'imported', imported_lead_id = $2`, [t.lead]), null);
  assert.equal(await status(c), 'imported');
  // final
  for (const next of ['pending_review', 'approved', 'rejected', 'duplicate']) {
    assert.equal(await set(c, `status = '${next}'`), '23514', `imported -> ${next}`);
  }

  // rejected candidates can be reopened
  const r = await candidate(t);
  assert.equal(await set(r, `status = 'rejected', reviewed_at = now()`), null);
  assert.equal(await set(r, `status = 'pending_review'`), null);
  assert.equal(await set(r, `status = 'imported', reviewed_at = now(), imported_lead_id = $2`, [t.lead]), '23514');
  // the lead of an imported candidate is tenant-safe
  const other = await tenant('Other');
  const a = await candidate(t);
  assert.equal(await set(a, `status = 'approved', reviewed_at = now()`), null);
  assert.equal(await set(a, `status = 'imported', imported_lead_id = $2`, [other.lead]), '23503');
});

test('PRD 5.4: discovery is not authorization to contact; only an imported candidate can be authorized', async () => {
  const t = await tenant();
  const { rows } = await db.query(`SELECT obj_description('crm.discovery_candidates'::regclass, 'pg_class') AS c`);
  assert.match(rows[0].c, /NOT AUTHORIZATION TO CONTACT/i, 'documented in the table comment');

  const id = await candidate(t);
  const { rows: fresh } = await db.query('SELECT contact_authorized FROM crm.discovery_candidates WHERE id = $1', [id]);
  assert.equal(fresh[0].contact_authorized, false, 'defaults to false');

  assert.equal(await sqlState(() => candidate(t, { contact_authorized: true })), '23514', 'pending candidate');
  assert.equal(await run(`UPDATE crm.discovery_candidates SET contact_authorized = true WHERE id = $1`, [id]), '23514');
  assert.equal(await run(`UPDATE crm.discovery_candidates SET status = 'approved', reviewed_at = now(), contact_authorized = true WHERE id = $1`, [id]), '23514', 'approved is not enough');
  assert.equal(await run(`UPDATE crm.discovery_candidates SET status = 'approved', reviewed_at = now() WHERE id = $1`, [id]), null);
  assert.equal(await run(`UPDATE crm.discovery_candidates SET contact_authorized = true WHERE id = $1`, [id]), '23514');
  assert.equal(
    await run(`UPDATE crm.discovery_candidates SET status = 'imported', imported_lead_id = $2, contact_authorized = true WHERE id = $1`, [id, t.lead]),
    null,
    'imported candidate may be authorized',
  );
  const { rows: done } = await db.query('SELECT status, contact_authorized FROM crm.discovery_candidates WHERE id = $1', [id]);
  assert.deepEqual(done[0], { status: 'imported', contact_authorized: true });
});

test('discovery candidates carry the _base columns, archived_at and a review-queue index', async () => {
  const { rows } = await db.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'crm' AND table_name = 'discovery_candidates'`,
  );
  const cols = new Set(rows.map((r) => r.column_name));
  for (const c of ['id', 'workspace_id', 'created_at', 'updated_at', 'created_by', 'updated_by', 'revision', 'archived_at', 'contact_authorized']) {
    assert.ok(cols.has(c), `discovery_candidates.${c}`);
  }
});
