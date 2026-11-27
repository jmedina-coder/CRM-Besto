-- NDcrm+ data model, part 8: commercial intelligence (data sources, evidence,
-- enrichments, discovery candidates).
--
-- Domain file: tables, constraints, indexes, comments and domain functions only.
-- RLS, grants, touch/audit triggers and FKs to crm.workspaces are applied by the
-- hardening migration. Polymorphic subject_type/subject_id columns have no FK
-- (a CHECK lists the allowed type names); user references go through
-- crm.memberships (C9).

-- ---------------------------------------------------------------------------
-- Data sources
-- ---------------------------------------------------------------------------
CREATE TABLE crm.data_sources (
  LIKE crm._base INCLUDING DEFAULTS,
  kind             text         NOT NULL,
  name             text         NOT NULL,
  base_url         text,
  terms_ref        text,
  allowed          boolean      NOT NULL DEFAULT false,
  reliability      numeric(4,3) NOT NULL DEFAULT 0.5,
  last_verified_at timestamptz,
  config           jsonb        NOT NULL DEFAULT '{}',
  archived_at      timestamptz,
  CONSTRAINT data_sources_pkey PRIMARY KEY (id),
  CONSTRAINT data_sources_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT data_sources_kind_check CHECK (kind IN ('api', 'scrape', 'manual', 'import')),
  CONSTRAINT data_sources_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT data_sources_base_url_check CHECK (base_url IS NULL OR base_url ~ '^https?://'),
  CONSTRAINT data_sources_reliability_check CHECK (reliability >= 0 AND reliability <= 1),
  CONSTRAINT data_sources_config_check CHECK (jsonb_typeof(config) = 'object'),
  -- scraping is only allowed for a source whose terms of use were reviewed (DI-03, DI-04)
  CONSTRAINT data_sources_scrape_terms_check CHECK (kind <> 'scrape' OR NOT allowed OR terms_ref IS NOT NULL)
);
CREATE UNIQUE INDEX uq_data_sources_name ON crm.data_sources (workspace_id, lower(name)) WHERE archived_at IS NULL;
CREATE INDEX idx_data_sources_allowed ON crm.data_sources (workspace_id, kind) WHERE allowed AND archived_at IS NULL;
COMMENT ON TABLE crm.data_sources IS 'PRD: §11 DataSource, DI-03, DI-04, DI-11. Origin of external data (api, scrape, manual, import) with terms reference, allowed flag and reliability 0-1; a scrape source can only be allowed when terms_ref is set.';

-- ---------------------------------------------------------------------------
-- Evidence (traceability of every external fact, DI-11)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.evidence (
  id               uuid         NOT NULL DEFAULT gen_random_uuid(),
  workspace_id     uuid         NOT NULL DEFAULT crm.current_workspace_id(),
  data_source_id   uuid         NOT NULL,
  subject_type     text         NOT NULL,
  subject_id       uuid         NOT NULL,
  url              text,
  extracted_at     timestamptz  NOT NULL DEFAULT now(),
  last_verified_at timestamptz,
  reliability      numeric(4,3) NOT NULL DEFAULT 0.5,
  payload          jsonb        NOT NULL DEFAULT '{}',
  content_hash     text,
  created_at       timestamptz  NOT NULL DEFAULT now(),
  updated_at       timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT evidence_pkey PRIMARY KEY (id),
  CONSTRAINT evidence_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT evidence_subject_type_check CHECK (subject_type IN ('company', 'person', 'lead', 'deal', 'candidate')),
  CONSTRAINT evidence_url_check CHECK (url IS NULL OR url ~ '^https?://'),
  CONSTRAINT evidence_reliability_check CHECK (reliability >= 0 AND reliability <= 1),
  CONSTRAINT evidence_payload_check CHECK (jsonb_typeof(payload) = 'object'),
  CONSTRAINT evidence_verified_order_check CHECK (last_verified_at IS NULL OR last_verified_at >= extracted_at),
  CONSTRAINT evidence_hash_check CHECK (content_hash IS NULL OR btrim(content_hash) <> ''),
  CONSTRAINT evidence_source_fk FOREIGN KEY (workspace_id, data_source_id)
    REFERENCES crm.data_sources (workspace_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_evidence_source ON crm.evidence (workspace_id, data_source_id, extracted_at DESC);
CREATE INDEX idx_evidence_subject ON crm.evidence (workspace_id, subject_type, subject_id);
CREATE INDEX idx_evidence_hash ON crm.evidence (workspace_id, content_hash) WHERE content_hash IS NOT NULL;
COMMENT ON TABLE crm.evidence IS 'PRD: §11 Evidence, DI-05, DI-11. Provenance of an external fact: source, URL, extraction date, last verification and reliability 0-1 for a company, person, lead, deal or discovery candidate.';

-- ---------------------------------------------------------------------------
-- Enrichments (proposed data changes that a human applies or rejects)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.enrichments (
  LIKE crm._base INCLUDING DEFAULTS,
  subject_type text         NOT NULL,
  subject_id   uuid         NOT NULL,
  provider     text         NOT NULL,
  fields       jsonb        NOT NULL DEFAULT '{}',
  confidence   numeric(4,3),
  status       text         NOT NULL DEFAULT 'proposed',
  applied_at   timestamptz,
  applied_by   uuid,
  CONSTRAINT enrichments_pkey PRIMARY KEY (id),
  CONSTRAINT enrichments_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT enrichments_subject_type_check CHECK (subject_type IN ('company', 'person', 'lead', 'deal', 'candidate')),
  CONSTRAINT enrichments_provider_check CHECK (btrim(provider) <> ''),
  CONSTRAINT enrichments_fields_check CHECK (jsonb_typeof(fields) = 'object'),
  CONSTRAINT enrichments_confidence_check CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  CONSTRAINT enrichments_status_check CHECK (status IN ('proposed', 'applied', 'rejected')),
  -- applied_at/applied_by exist only for applied enrichments
  CONSTRAINT enrichments_applied_check CHECK (
    (status = 'applied' AND applied_at IS NOT NULL) OR (status <> 'applied' AND applied_at IS NULL AND applied_by IS NULL)
  ),
  CONSTRAINT enrichments_applied_by_fk FOREIGN KEY (workspace_id, applied_by)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (applied_by)
);
CREATE INDEX idx_enrichments_subject ON crm.enrichments (workspace_id, subject_type, subject_id);
CREATE INDEX idx_enrichments_applied_by ON crm.enrichments (workspace_id, applied_by) WHERE applied_by IS NOT NULL;
CREATE INDEX idx_enrichments_proposed ON crm.enrichments (workspace_id, created_at) WHERE status = 'proposed';
COMMENT ON TABLE crm.enrichments IS 'PRD: §11 Enrichment, DI-08. Data proposed by a provider (fields + confidence 0-1) for a company, person, lead, deal or candidate; applied_at/applied_by only when status = applied.';

-- ---------------------------------------------------------------------------
-- Discovery candidates
-- ---------------------------------------------------------------------------
CREATE TABLE crm.discovery_candidates (
  LIKE crm._base INCLUDING DEFAULTS,
  data_source_id          uuid    NOT NULL,
  evidence_id             uuid,
  name                    text    NOT NULL,
  normalized              jsonb   NOT NULL DEFAULT '{}',
  city                    text,
  department              text,
  category                text,
  territory_id            uuid,
  potential_score         integer NOT NULL DEFAULT 0,
  status                  text    NOT NULL DEFAULT 'pending_review',
  duplicate_of_company_id uuid,
  reviewed_by             uuid,
  reviewed_at             timestamptz,
  imported_lead_id        uuid,
  dedupe_key              text    NOT NULL,
  contact_authorized      boolean NOT NULL DEFAULT false,
  archived_at             timestamptz,
  CONSTRAINT discovery_candidates_pkey PRIMARY KEY (id),
  CONSTRAINT discovery_candidates_ws_id_key UNIQUE (workspace_id, id),
  -- the same business is never proposed twice in a workspace (DI-09)
  CONSTRAINT discovery_candidates_dedupe_key UNIQUE (workspace_id, dedupe_key),
  CONSTRAINT discovery_candidates_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT discovery_candidates_dedupe_check CHECK (btrim(dedupe_key) <> ''),
  CONSTRAINT discovery_candidates_normalized_check CHECK (jsonb_typeof(normalized) = 'object'),
  CONSTRAINT discovery_candidates_score_check CHECK (potential_score >= 0 AND potential_score <= 100),
  CONSTRAINT discovery_candidates_status_check CHECK (
    status IN ('pending_review', 'approved', 'rejected', 'imported', 'duplicate')
  ),
  -- a duplicate points at the company it duplicates, and only a duplicate does
  CONSTRAINT discovery_candidates_duplicate_check CHECK (
    (status = 'duplicate') = (duplicate_of_company_id IS NOT NULL)
  ),
  -- a human decision is stamped
  CONSTRAINT discovery_candidates_reviewed_check CHECK (
    status NOT IN ('approved', 'rejected', 'imported') OR reviewed_at IS NOT NULL
  ),
  -- importing creates the lead; the lead link exists only for imported candidates
  CONSTRAINT discovery_candidates_imported_check CHECK (
    (status = 'imported') = (imported_lead_id IS NOT NULL)
  ),
  -- PRD section 5.4: discovery is not authorization to contact. Contact can only be
  -- authorized for a candidate that was reviewed, approved and imported as a lead.
  CONSTRAINT discovery_candidates_contact_check CHECK (NOT contact_authorized OR status = 'imported'),
  CONSTRAINT discovery_candidates_source_fk FOREIGN KEY (workspace_id, data_source_id)
    REFERENCES crm.data_sources (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT discovery_candidates_evidence_fk FOREIGN KEY (workspace_id, evidence_id)
    REFERENCES crm.evidence (workspace_id, id) ON DELETE SET NULL (evidence_id),
  CONSTRAINT discovery_candidates_territory_fk FOREIGN KEY (workspace_id, territory_id)
    REFERENCES crm.territories (workspace_id, id) ON DELETE SET NULL (territory_id),
  -- the link is part of a CHECK, so the target is kept (archive, never delete)
  CONSTRAINT discovery_candidates_company_fk FOREIGN KEY (workspace_id, duplicate_of_company_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT discovery_candidates_lead_fk FOREIGN KEY (workspace_id, imported_lead_id)
    REFERENCES crm.leads (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT discovery_candidates_reviewed_by_fk FOREIGN KEY (workspace_id, reviewed_by)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (reviewed_by)
);
CREATE INDEX idx_discovery_candidates_source ON crm.discovery_candidates (workspace_id, data_source_id);
CREATE INDEX idx_discovery_candidates_evidence ON crm.discovery_candidates (workspace_id, evidence_id) WHERE evidence_id IS NOT NULL;
CREATE INDEX idx_discovery_candidates_territory ON crm.discovery_candidates (workspace_id, territory_id) WHERE territory_id IS NOT NULL;
CREATE INDEX idx_discovery_candidates_company ON crm.discovery_candidates (workspace_id, duplicate_of_company_id) WHERE duplicate_of_company_id IS NOT NULL;
CREATE INDEX idx_discovery_candidates_lead ON crm.discovery_candidates (workspace_id, imported_lead_id) WHERE imported_lead_id IS NOT NULL;
CREATE INDEX idx_discovery_candidates_reviewed_by ON crm.discovery_candidates (workspace_id, reviewed_by) WHERE reviewed_by IS NOT NULL;
CREATE INDEX idx_discovery_candidates_queue ON crm.discovery_candidates (workspace_id, potential_score DESC) WHERE status = 'pending_review' AND archived_at IS NULL;
CREATE INDEX idx_discovery_candidates_name_trgm ON crm.discovery_candidates USING gin (name gin_trgm_ops);
COMMENT ON TABLE crm.discovery_candidates IS 'PRD: §5.4, DI-01,DI-02, DI-06, DI-07, DI-09, DI-10, DI-12, DI-13, DI-14. Businesses found by discovery, reviewed by a human before import; unique (workspace, dedupe_key); potential_score 0-100. DISCOVERY IS NOT AUTHORIZATION TO CONTACT (PRD 5.4): contact_authorized defaults to false and can only be true when status = imported.';

-- Status flow: pending_review -> approved | rejected | duplicate; approved -> imported | rejected | duplicate;
-- rejected / duplicate -> pending_review (reopen); imported is final. A candidate is created
-- pending_review (or duplicate when detected on arrival), never already approved or imported.
CREATE OR REPLACE FUNCTION crm.check_discovery_status_flow() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('pending_review', 'duplicate') THEN
      RAISE EXCEPTION 'a discovery candidate starts as pending_review or duplicate, not %', NEW.status
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.status IS DISTINCT FROM OLD.status AND NOT (
    (OLD.status = 'pending_review' AND NEW.status IN ('approved', 'rejected', 'duplicate'))
    OR (OLD.status = 'approved' AND NEW.status IN ('imported', 'rejected', 'duplicate'))
    OR (OLD.status IN ('rejected', 'duplicate') AND NEW.status = 'pending_review')
  ) THEN
    RAISE EXCEPTION 'invalid discovery candidate status change % -> %', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER discovery_candidates_status_flow BEFORE INSERT OR UPDATE OF status ON crm.discovery_candidates
  FOR EACH ROW EXECUTE FUNCTION crm.check_discovery_status_flow();
COMMENT ON FUNCTION crm.check_discovery_status_flow() IS 'Trigger: enforces the discovery candidate status flow (imported is final; import requires prior approval).';
