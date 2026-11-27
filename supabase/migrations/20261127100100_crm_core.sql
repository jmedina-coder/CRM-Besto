-- NDcrm+ data model, part 2: core CRM (territories, tags, companies, branches,
-- people, contact points, relationships, consents, duplicates, files, imports
-- and export requests).
--
-- Domain file: tables, constraints, indexes and comments only. RLS, grants,
-- touch/audit triggers and FKs to crm.workspaces are applied by the hardening
-- migration. Optional FKs use ON DELETE SET NULL (col); composite FKs keep every
-- reference inside one tenant.

-- ---------------------------------------------------------------------------
-- Territories and tags
-- ---------------------------------------------------------------------------
CREATE TABLE crm.territories (
  LIKE crm._base INCLUDING DEFAULTS,
  parent_id   uuid,
  kind        text NOT NULL,
  name        text NOT NULL,
  code        text,
  archived_at timestamptz,
  CONSTRAINT territories_pkey PRIMARY KEY (id),
  CONSTRAINT territories_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT territories_kind_check CHECK (kind IN ('country', 'department', 'city', 'zone')),
  CONSTRAINT territories_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT territories_not_own_parent_check CHECK (parent_id IS DISTINCT FROM id),
  CONSTRAINT territories_parent_fk FOREIGN KEY (workspace_id, parent_id)
    REFERENCES crm.territories (workspace_id, id) ON DELETE SET NULL (parent_id)
);
CREATE UNIQUE INDEX uq_territories_code ON crm.territories (workspace_id, kind, code) WHERE code IS NOT NULL;
CREATE INDEX idx_territories_parent ON crm.territories (workspace_id, parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX idx_territories_kind ON crm.territories (workspace_id, kind) WHERE archived_at IS NULL;
COMMENT ON TABLE crm.territories IS 'PRD: §5.2, CO-02, LE-09. Geographic hierarchy (country > department > city > zone) used to segment companies and leads.';

CREATE TABLE crm.tags (
  LIKE crm._base INCLUDING DEFAULTS,
  name  text NOT NULL,
  color text,
  CONSTRAINT tags_pkey PRIMARY KEY (id),
  CONSTRAINT tags_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT tags_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT tags_color_check CHECK (color IS NULL OR color ~ '^#[0-9A-Fa-f]{6}$')
);
CREATE UNIQUE INDEX uq_tags_name ON crm.tags (workspace_id, lower(name));
COMMENT ON TABLE crm.tags IS 'PRD: CO-09, DD-08. Free-form labels applicable to any entity.';

CREATE TABLE crm.taggings (
  id           uuid        NOT NULL DEFAULT gen_random_uuid(),
  workspace_id uuid        NOT NULL DEFAULT crm.current_workspace_id(),
  tag_id       uuid        NOT NULL,
  entity_type  text        NOT NULL,
  entity_id    uuid        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  CONSTRAINT taggings_pkey PRIMARY KEY (id),
  CONSTRAINT taggings_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT taggings_unique UNIQUE (workspace_id, tag_id, entity_type, entity_id),
  CONSTRAINT taggings_entity_type_check CHECK (entity_type ~ '^[a-z][a-z_]*$'),
  CONSTRAINT taggings_tag_fk FOREIGN KEY (workspace_id, tag_id)
    REFERENCES crm.tags (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_taggings_entity ON crm.taggings (workspace_id, entity_type, entity_id);
COMMENT ON TABLE crm.taggings IS 'PRD: CO-09, DD-08. Polymorphic tag assignment (entity_type + entity_id, no FK by design).';

-- ---------------------------------------------------------------------------
-- Companies and branches
-- ---------------------------------------------------------------------------
CREATE TABLE crm.companies (
  LIKE crm._base INCLUDING DEFAULTS,
  legal_name     text,
  trade_name     text,
  nit            text,
  industry       text,
  category       text,
  website        text,
  phone          text,
  email          citext,
  address        text,
  city           text,
  department     text,
  territory_id   uuid,
  owner_id       uuid,
  status         text  NOT NULL DEFAULT 'prospect',
  commercial     jsonb NOT NULL DEFAULT '{}',
  merged_into_id uuid,
  archived_at    timestamptz,
  search         tsvector GENERATED ALWAYS AS (
    to_tsvector('simple'::regconfig,
      coalesce(legal_name, '') || ' ' || coalesce(trade_name, '') || ' ' ||
      coalesce(nit, '') || ' ' || coalesce(city, '') || ' ' || coalesce(industry, ''))
  ) STORED,
  CONSTRAINT companies_pkey PRIMARY KEY (id),
  CONSTRAINT companies_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT companies_name_check CHECK (
    coalesce(nullif(btrim(legal_name), ''), nullif(btrim(trade_name), '')) IS NOT NULL
  ),
  CONSTRAINT companies_nit_check CHECK (nit IS NULL OR (nit = btrim(nit) AND nit <> '')),
  CONSTRAINT companies_status_check CHECK (status IN ('prospect', 'customer', 'inactive')),
  CONSTRAINT companies_merge_check CHECK (
    merged_into_id IS NULL OR (merged_into_id <> id AND archived_at IS NOT NULL)
  ),
  CONSTRAINT companies_territory_fk FOREIGN KEY (workspace_id, territory_id)
    REFERENCES crm.territories (workspace_id, id) ON DELETE SET NULL (territory_id),
  CONSTRAINT companies_merged_into_fk FOREIGN KEY (workspace_id, merged_into_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE SET NULL (merged_into_id),
  CONSTRAINT companies_owner_fk FOREIGN KEY (workspace_id, owner_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (owner_id)
);
-- CO-04: NIT unique per workspace among non-archived companies.
CREATE UNIQUE INDEX uq_companies_nit ON crm.companies (workspace_id, nit) WHERE nit IS NOT NULL AND archived_at IS NULL;
CREATE INDEX idx_companies_owner ON crm.companies (workspace_id, owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX idx_companies_territory ON crm.companies (workspace_id, territory_id) WHERE territory_id IS NOT NULL;
CREATE INDEX idx_companies_merged_into ON crm.companies (workspace_id, merged_into_id) WHERE merged_into_id IS NOT NULL;
CREATE INDEX idx_companies_active_status ON crm.companies (workspace_id, status) WHERE archived_at IS NULL;
CREATE INDEX idx_companies_search ON crm.companies USING gin (search);
CREATE INDEX idx_companies_legal_name_trgm ON crm.companies USING gin (legal_name gin_trgm_ops);
CREATE INDEX idx_companies_trade_name_trgm ON crm.companies USING gin (trade_name gin_trgm_ops);
COMMENT ON TABLE crm.companies IS 'PRD: §11 Company, CO-01, CO-02, CO-04, CO-05, CO-07, CO-08, CO-09. Companies; archived instead of deleted; NIT unique among non-archived; at least one of legal_name/trade_name.';

CREATE TABLE crm.branches (
  LIKE crm._base INCLUDING DEFAULTS,
  company_id  uuid    NOT NULL,
  name        text    NOT NULL,
  address     text,
  city        text,
  department  text,
  phone       text,
  is_main     boolean NOT NULL DEFAULT false,
  archived_at timestamptz,
  CONSTRAINT branches_pkey PRIMARY KEY (id),
  CONSTRAINT branches_ws_id_key UNIQUE (workspace_id, id),
  -- lets relationships prove that a branch belongs to the same company
  CONSTRAINT branches_ws_company_id_key UNIQUE (workspace_id, company_id, id),
  CONSTRAINT branches_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT branches_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_branches_main ON crm.branches (workspace_id, company_id) WHERE is_main AND archived_at IS NULL;
CREATE INDEX idx_branches_company ON crm.branches (workspace_id, company_id) WHERE archived_at IS NULL;
COMMENT ON TABLE crm.branches IS 'PRD: §11 Branch, CO-02. Branches/locations of a company; at most one active main branch.';

-- ---------------------------------------------------------------------------
-- People and contact points
-- ---------------------------------------------------------------------------
CREATE TABLE crm.people (
  LIKE crm._base INCLUDING DEFAULTS,
  full_name          text    NOT NULL,
  first_name         text,
  last_name          text,
  preferred_channel  text,
  preferred_language text,
  timezone           text,
  do_not_contact     boolean NOT NULL DEFAULT false,
  verified_at        timestamptz,
  merged_into_id     uuid,
  archived_at        timestamptz,
  search             tsvector GENERATED ALWAYS AS (
    to_tsvector('simple'::regconfig,
      coalesce(full_name, '') || ' ' || coalesce(first_name, '') || ' ' || coalesce(last_name, ''))
  ) STORED,
  CONSTRAINT people_pkey PRIMARY KEY (id),
  CONSTRAINT people_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT people_full_name_check CHECK (btrim(full_name) <> ''),
  CONSTRAINT people_preferred_channel_check CHECK (
    preferred_channel IS NULL OR preferred_channel IN ('email', 'whatsapp', 'sms', 'call')
  ),
  CONSTRAINT people_preferred_language_check CHECK (
    preferred_language IS NULL OR preferred_language ~ '^[a-z]{2}(-[A-Z]{2})?$'
  ),
  CONSTRAINT people_merge_check CHECK (
    merged_into_id IS NULL OR (merged_into_id <> id AND archived_at IS NOT NULL)
  ),
  CONSTRAINT people_merged_into_fk FOREIGN KEY (workspace_id, merged_into_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE SET NULL (merged_into_id)
);
CREATE INDEX idx_people_merged_into ON crm.people (workspace_id, merged_into_id) WHERE merged_into_id IS NOT NULL;
CREATE INDEX idx_people_active ON crm.people (workspace_id, created_at DESC) WHERE archived_at IS NULL;
CREATE INDEX idx_people_search ON crm.people USING gin (search);
CREATE INDEX idx_people_full_name_trgm ON crm.people USING gin (full_name gin_trgm_ops);
COMMENT ON TABLE crm.people IS 'PRD: §11 Person, PE-01, PE-06, PE-09. People are independent of companies; links live in crm.relationships.';

CREATE TABLE crm.person_emails (
  LIKE crm._base INCLUDING DEFAULTS,
  person_id   uuid    NOT NULL,
  email       citext  NOT NULL,
  label       text,
  is_primary  boolean NOT NULL DEFAULT false,
  verified_at timestamptz,
  CONSTRAINT person_emails_pkey PRIMARY KEY (id),
  CONSTRAINT person_emails_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT person_emails_unique UNIQUE (workspace_id, person_id, email),
  CONSTRAINT person_emails_email_check CHECK (email::text ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  CONSTRAINT person_emails_person_fk FOREIGN KEY (workspace_id, person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_person_emails_primary ON crm.person_emails (workspace_id, person_id) WHERE is_primary;
CREATE INDEX idx_person_emails_email ON crm.person_emails (workspace_id, email);
COMMENT ON TABLE crm.person_emails IS 'PRD: PE-05, CO-08. Multiple emails per person; exactly one may be primary.';

CREATE TABLE crm.person_phones (
  LIKE crm._base INCLUDING DEFAULTS,
  person_id   uuid    NOT NULL,
  e164        text    NOT NULL,
  kind        text    NOT NULL DEFAULT 'mobile',
  is_whatsapp boolean NOT NULL DEFAULT false,
  is_primary  boolean NOT NULL DEFAULT false,
  verified_at timestamptz,
  CONSTRAINT person_phones_pkey PRIMARY KEY (id),
  CONSTRAINT person_phones_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT person_phones_unique UNIQUE (workspace_id, person_id, e164),
  CONSTRAINT person_phones_e164_check CHECK (e164 ~ '^\+[1-9][0-9]{6,14}$'),
  CONSTRAINT person_phones_kind_check CHECK (kind IN ('mobile', 'landline', 'work', 'home', 'other')),
  CONSTRAINT person_phones_person_fk FOREIGN KEY (workspace_id, person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_person_phones_primary ON crm.person_phones (workspace_id, person_id) WHERE is_primary;
CREATE INDEX idx_person_phones_e164 ON crm.person_phones (workspace_id, e164);
COMMENT ON TABLE crm.person_phones IS 'PRD: PE-05, CM-01, CO-08. Phones in E.164 (WhatsApp flag); exactly one may be primary.';

-- ---------------------------------------------------------------------------
-- Company <-> person relationships
-- ---------------------------------------------------------------------------
CREATE TABLE crm.relationships (
  LIKE crm._base INCLUDING DEFAULTS,
  company_id  uuid    NOT NULL,
  person_id   uuid    NOT NULL,
  branch_id   uuid,
  title       text,
  role_kind   text    NOT NULL DEFAULT 'other',
  is_buyer    boolean NOT NULL DEFAULT false,
  is_primary  boolean NOT NULL DEFAULT false,
  started_on  date,
  ended_on    date,
  CONSTRAINT relationships_pkey PRIMARY KEY (id),
  CONSTRAINT relationships_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT relationships_role_kind_check CHECK (
    role_kind IN ('owner', 'administrator', 'manager', 'finance', 'buyer', 'decision_maker', 'employee', 'other')
  ),
  CONSTRAINT relationships_period_check CHECK (ended_on IS NULL OR started_on IS NULL OR ended_on >= started_on),
  CONSTRAINT relationships_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT relationships_person_fk FOREIGN KEY (workspace_id, person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE RESTRICT,
  -- the branch must belong to the same company (MATCH SIMPLE: skipped when branch_id is NULL)
  CONSTRAINT relationships_branch_fk FOREIGN KEY (workspace_id, company_id, branch_id)
    REFERENCES crm.branches (workspace_id, company_id, id) ON DELETE SET NULL (branch_id)
);
-- PE-10: one primary contact per company among active (not ended) relationships.
CREATE UNIQUE INDEX uq_relationships_primary ON crm.relationships (workspace_id, company_id)
  WHERE is_primary AND ended_on IS NULL;
CREATE INDEX idx_relationships_company ON crm.relationships (workspace_id, company_id) WHERE ended_on IS NULL;
CREATE INDEX idx_relationships_person ON crm.relationships (workspace_id, person_id) WHERE ended_on IS NULL;
CREATE INDEX idx_relationships_branch ON crm.relationships (workspace_id, branch_id) WHERE branch_id IS NOT NULL;
COMMENT ON TABLE crm.relationships IS 'PRD: §11 Relationship, CO-03, PE-02, PE-03, PE-04, PE-10. Person at a company with role, buyer flag and period; one primary contact per company while active.';

-- ---------------------------------------------------------------------------
-- Consent
-- ---------------------------------------------------------------------------
CREATE TABLE crm.consents (
  LIKE crm._base INCLUDING DEFAULTS,
  person_id  uuid  NOT NULL,
  channel    text  NOT NULL,
  purpose    text  NOT NULL,
  status     text  NOT NULL,
  source     text,
  granted_at timestamptz,
  revoked_at timestamptz,
  evidence   jsonb NOT NULL DEFAULT '{}',
  CONSTRAINT consents_pkey PRIMARY KEY (id),
  CONSTRAINT consents_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT consents_unique UNIQUE (workspace_id, person_id, channel, purpose),
  CONSTRAINT consents_channel_check CHECK (channel IN ('email', 'whatsapp', 'sms', 'call', 'any')),
  CONSTRAINT consents_purpose_check CHECK (btrim(purpose) <> ''),
  CONSTRAINT consents_status_check CHECK (status IN ('granted', 'revoked', 'restricted')),
  CONSTRAINT consents_granted_check CHECK (status <> 'granted' OR granted_at IS NOT NULL),
  CONSTRAINT consents_revoked_check CHECK (status <> 'revoked' OR revoked_at IS NOT NULL),
  CONSTRAINT consents_period_check CHECK (revoked_at IS NULL OR granted_at IS NULL OR revoked_at >= granted_at),
  CONSTRAINT consents_person_fk FOREIGN KEY (workspace_id, person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE RESTRICT
);
COMMENT ON TABLE crm.consents IS 'PRD: §11 Consent, PE-08, CM-12. Current consent per person, channel and purpose; history is kept in crm.audit_log.';

-- ---------------------------------------------------------------------------
-- Duplicate detection
-- ---------------------------------------------------------------------------
CREATE TABLE crm.duplicate_candidates (
  LIKE crm._base INCLUDING DEFAULTS,
  entity_type text          NOT NULL,
  left_id     uuid          NOT NULL,
  right_id    uuid          NOT NULL,
  score       numeric(5, 2) NOT NULL,
  status      text          NOT NULL DEFAULT 'pending',
  reviewed_by uuid,
  reviewed_at timestamptz,
  CONSTRAINT duplicate_candidates_pkey PRIMARY KEY (id),
  CONSTRAINT duplicate_candidates_ws_id_key UNIQUE (workspace_id, id),
  -- canonical pair order (left < right) makes the unique key symmetric
  CONSTRAINT duplicate_candidates_order_check CHECK (left_id < right_id),
  CONSTRAINT duplicate_candidates_unique UNIQUE (workspace_id, entity_type, left_id, right_id),
  CONSTRAINT duplicate_candidates_entity_type_check CHECK (entity_type IN ('company', 'person')),
  CONSTRAINT duplicate_candidates_score_check CHECK (score >= 0 AND score <= 100),
  CONSTRAINT duplicate_candidates_status_check CHECK (status IN ('pending', 'merged', 'dismissed')),
  CONSTRAINT duplicate_candidates_reviewed_check CHECK (status = 'pending' OR reviewed_at IS NOT NULL),
  CONSTRAINT duplicate_candidates_reviewed_by_fk FOREIGN KEY (workspace_id, reviewed_by)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (reviewed_by)
);
CREATE INDEX idx_duplicate_candidates_pending ON crm.duplicate_candidates (workspace_id, entity_type, score DESC) WHERE status = 'pending';
CREATE INDEX idx_duplicate_candidates_reviewed_by ON crm.duplicate_candidates (workspace_id, reviewed_by) WHERE reviewed_by IS NOT NULL;
CREATE INDEX idx_duplicate_candidates_left ON crm.duplicate_candidates (workspace_id, left_id);
CREATE INDEX idx_duplicate_candidates_right ON crm.duplicate_candidates (workspace_id, right_id);
COMMENT ON TABLE crm.duplicate_candidates IS 'PRD: CO-08, PE-09. Suspected duplicates for review. Pair is stored in canonical order (left_id < right_id).';

-- ---------------------------------------------------------------------------
-- Files, imports, exports
-- ---------------------------------------------------------------------------
CREATE TABLE crm.files (
  LIKE crm._base INCLUDING DEFAULTS,
  storage_key text   NOT NULL,
  filename    text   NOT NULL,
  mime_type   text,
  size_bytes  bigint NOT NULL DEFAULT 0,
  sha256      text,
  uploaded_by uuid,
  CONSTRAINT files_pkey PRIMARY KEY (id),
  CONSTRAINT files_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT files_storage_key_key UNIQUE (workspace_id, storage_key),
  CONSTRAINT files_filename_check CHECK (btrim(filename) <> ''),
  CONSTRAINT files_size_check CHECK (size_bytes >= 0),
  CONSTRAINT files_sha256_check CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT files_uploaded_by_fk FOREIGN KEY (workspace_id, uploaded_by)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (uploaded_by)
);
CREATE INDEX idx_files_uploaded_by ON crm.files (workspace_id, uploaded_by) WHERE uploaded_by IS NOT NULL;
COMMENT ON TABLE crm.files IS 'PRD: CO-05. File metadata; the bytes live in object storage (storage_key).';

CREATE TABLE crm.file_links (
  id           uuid        NOT NULL DEFAULT gen_random_uuid(),
  workspace_id uuid        NOT NULL DEFAULT crm.current_workspace_id(),
  file_id      uuid        NOT NULL,
  entity_type  text        NOT NULL,
  entity_id    uuid        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  CONSTRAINT file_links_pkey PRIMARY KEY (id),
  CONSTRAINT file_links_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT file_links_unique UNIQUE (workspace_id, file_id, entity_type, entity_id),
  CONSTRAINT file_links_entity_type_check CHECK (entity_type ~ '^[a-z][a-z_]*$'),
  CONSTRAINT file_links_file_fk FOREIGN KEY (workspace_id, file_id)
    REFERENCES crm.files (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_file_links_entity ON crm.file_links (workspace_id, entity_type, entity_id);
COMMENT ON TABLE crm.file_links IS 'PRD: CO-05. Attaches a file to any entity (polymorphic entity_type + entity_id).';

CREATE TABLE crm.import_jobs (
  LIKE crm._base INCLUDING DEFAULTS,
  kind        text  NOT NULL,
  status      text  NOT NULL DEFAULT 'queued',
  file_id     uuid,
  mapping     jsonb NOT NULL DEFAULT '{}',
  report      jsonb NOT NULL DEFAULT '{}',
  started_at  timestamptz,
  finished_at timestamptz,
  CONSTRAINT import_jobs_pkey PRIMARY KEY (id),
  CONSTRAINT import_jobs_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT import_jobs_kind_check CHECK (kind IN ('companies', 'people', 'leads', 'other')),
  CONSTRAINT import_jobs_status_check CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  CONSTRAINT import_jobs_period_check CHECK (finished_at IS NULL OR started_at IS NULL OR finished_at >= started_at),
  CONSTRAINT import_jobs_file_fk FOREIGN KEY (workspace_id, file_id)
    REFERENCES crm.files (workspace_id, id) ON DELETE SET NULL (file_id)
);
CREATE INDEX idx_import_jobs_file ON crm.import_jobs (workspace_id, file_id) WHERE file_id IS NOT NULL;
CREATE INDEX idx_import_jobs_status ON crm.import_jobs (workspace_id, status, created_at DESC);
COMMENT ON TABLE crm.import_jobs IS 'PRD: CO-10. Bulk import jobs with column mapping and a result report.';

CREATE TABLE crm.export_requests (
  LIKE crm._base INCLUDING DEFAULTS,
  entity_type  text  NOT NULL,
  filters      jsonb NOT NULL DEFAULT '{}',
  row_count    integer,
  status       text  NOT NULL DEFAULT 'requested',
  requested_by uuid  NOT NULL,
  approved_by  uuid,
  decided_at   timestamptz,
  file_id      uuid,
  CONSTRAINT export_requests_pkey PRIMARY KEY (id),
  CONSTRAINT export_requests_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT export_requests_entity_type_check CHECK (entity_type ~ '^[a-z][a-z_]*$'),
  CONSTRAINT export_requests_status_check CHECK (status IN ('requested', 'approved', 'rejected', 'completed')),
  CONSTRAINT export_requests_row_count_check CHECK (row_count IS NULL OR row_count >= 0),
  CONSTRAINT export_requests_decision_check CHECK (
    status NOT IN ('approved', 'rejected', 'completed') OR (approved_by IS NOT NULL AND decided_at IS NOT NULL)
  ),
  CONSTRAINT export_requests_requested_by_fk FOREIGN KEY (workspace_id, requested_by)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT export_requests_approved_by_fk FOREIGN KEY (workspace_id, approved_by)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (approved_by),
  CONSTRAINT export_requests_file_fk FOREIGN KEY (workspace_id, file_id)
    REFERENCES crm.files (workspace_id, id) ON DELETE SET NULL (file_id)
);
CREATE INDEX idx_export_requests_status ON crm.export_requests (workspace_id, status, created_at DESC);
CREATE INDEX idx_export_requests_requested_by ON crm.export_requests (workspace_id, requested_by);
CREATE INDEX idx_export_requests_approved_by ON crm.export_requests (workspace_id, approved_by) WHERE approved_by IS NOT NULL;
CREATE INDEX idx_export_requests_file ON crm.export_requests (workspace_id, file_id) WHERE file_id IS NOT NULL;
COMMENT ON TABLE crm.export_requests IS 'PRD: §7 data.export, RNF-07. Exports are requested and approved/rejected; the decider is recorded.';
