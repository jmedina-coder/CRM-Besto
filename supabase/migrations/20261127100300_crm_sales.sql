-- NDcrm+ data model, part 5: sales (lead sources, loss reasons, scoring, leads,
-- pipelines, deals, stage history, deal items, proposals and discount approvals).
--
-- Domain file: tables, constraints, indexes, comments and domain functions only.
-- RLS, grants, touch/audit triggers and FKs to crm.workspaces are applied by the
-- hardening migration. Every reference stays inside one tenant (composite FKs);
-- user references go through crm.memberships (C9).

-- ---------------------------------------------------------------------------
-- Reference data
-- ---------------------------------------------------------------------------
CREATE TABLE crm.lead_sources (
  LIKE crm._base INCLUDING DEFAULTS,
  name        text NOT NULL,
  kind        text NOT NULL DEFAULT 'other',
  archived_at timestamptz,
  CONSTRAINT lead_sources_pkey PRIMARY KEY (id),
  CONSTRAINT lead_sources_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT lead_sources_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT lead_sources_kind_check CHECK (
    kind IN ('web', 'form', 'referral', 'campaign', 'import', 'manual', 'event', 'api', 'discovery', 'other')
  )
);
CREATE UNIQUE INDEX uq_lead_sources_name ON crm.lead_sources (workspace_id, lower(name)) WHERE archived_at IS NULL;
COMMENT ON TABLE crm.lead_sources IS 'PRD: LE-01, LE-03. Where a lead came from (web, form, referral, campaign, import, ...).';

CREATE TABLE crm.loss_reasons (
  LIKE crm._base INCLUDING DEFAULTS,
  kind      text    NOT NULL,
  name      text    NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  CONSTRAINT loss_reasons_pkey PRIMARY KEY (id),
  CONSTRAINT loss_reasons_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT loss_reasons_kind_check CHECK (kind IN ('lead', 'deal')),
  CONSTRAINT loss_reasons_name_check CHECK (btrim(name) <> '')
);
CREATE UNIQUE INDEX uq_loss_reasons_name ON crm.loss_reasons (workspace_id, kind, lower(name));
COMMENT ON TABLE crm.loss_reasons IS 'PRD: LE-10, PI-11. Catalog of reasons to discard a lead (kind lead) or lose a deal (kind deal). Deactivate instead of deleting.';

-- A reason must be used only by the entity kind it was defined for. Raised only
-- when the reason exists in the same workspace with another kind, so a missing
-- or foreign-tenant id still surfaces as the foreign key violation.
CREATE OR REPLACE FUNCTION crm.check_loss_reason_kind() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  rid uuid := nullif(to_jsonb(NEW) ->> TG_ARGV[0], '')::uuid;
BEGIN
  IF rid IS NOT NULL AND EXISTS (
    SELECT 1 FROM crm.loss_reasons r
     WHERE r.workspace_id = NEW.workspace_id AND r.id = rid AND r.kind <> TG_ARGV[1]
  ) THEN
    RAISE EXCEPTION '% must reference a loss reason of kind %', TG_ARGV[0], TG_ARGV[1]
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
COMMENT ON FUNCTION crm.check_loss_reason_kind() IS 'Trigger helper: TG_ARGV[0] = column holding the loss_reasons id, TG_ARGV[1] = required kind (lead|deal).';

CREATE TABLE crm.scoring_rules (
  LIKE crm._base INCLUDING DEFAULTS,
  name      text          NOT NULL,
  criteria  jsonb         NOT NULL DEFAULT '{}',
  weight    numeric(7, 2) NOT NULL DEFAULT 0,
  is_active boolean       NOT NULL DEFAULT true,
  version   integer       NOT NULL DEFAULT 1,
  CONSTRAINT scoring_rules_pkey PRIMARY KEY (id),
  CONSTRAINT scoring_rules_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT scoring_rules_ws_name_version_key UNIQUE (workspace_id, name, version),
  CONSTRAINT scoring_rules_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT scoring_rules_weight_check CHECK (weight >= -100 AND weight <= 100),
  CONSTRAINT scoring_rules_version_check CHECK (version >= 1)
);
COMMENT ON TABLE crm.scoring_rules IS 'PRD: LE-02. Configurable lead scoring rules (criteria + weight), versioned so a score can be explained.';

-- ---------------------------------------------------------------------------
-- Leads
-- ---------------------------------------------------------------------------
CREATE TABLE crm.leads (
  LIKE crm._base INCLUDING DEFAULTS,
  title             text,
  person_id         uuid,
  company_id        uuid,
  source_id         uuid,
  owner_id          uuid,
  territory_id      uuid,
  status            text    NOT NULL DEFAULT 'new',
  qualification     text,
  score             integer NOT NULL DEFAULT 0,
  next_action       text,
  next_action_at    timestamptz,
  discard_reason_id uuid,
  converted_deal_id uuid,
  last_activity_at  timestamptz,
  archived_at       timestamptz,
  search            tsvector GENERATED ALWAYS AS (
    to_tsvector('simple'::regconfig,
      coalesce(title, '') || ' ' || coalesce(qualification, '') || ' ' || coalesce(next_action, ''))
  ) STORED,
  CONSTRAINT leads_pkey PRIMARY KEY (id),
  CONSTRAINT leads_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT leads_status_check CHECK (status IN ('new', 'contacted', 'qualified', 'discarded', 'converted')),
  CONSTRAINT leads_qualification_check CHECK (qualification IS NULL OR btrim(qualification) <> ''),
  -- LE-02
  CONSTRAINT leads_score_check CHECK (score >= 0 AND score <= 100),
  -- LE-01: a lead is about a person, a company or both
  CONSTRAINT leads_subject_check CHECK (person_id IS NOT NULL OR company_id IS NOT NULL),
  -- LE-12: an open lead always has a next action
  CONSTRAINT leads_next_action_check CHECK (
    status IN ('discarded', 'converted') OR nullif(btrim(next_action), '') IS NOT NULL
  ),
  -- LE-10: discarding needs a reason
  CONSTRAINT leads_discard_reason_check CHECK (status <> 'discarded' OR discard_reason_id IS NOT NULL),
  CONSTRAINT leads_converted_check CHECK ((status = 'converted') = (converted_deal_id IS NOT NULL)),
  -- contact subject must exist; leads are archived, never deleted (RESTRICT keeps the subject check true)
  CONSTRAINT leads_person_fk FOREIGN KEY (workspace_id, person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT leads_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT leads_source_fk FOREIGN KEY (workspace_id, source_id)
    REFERENCES crm.lead_sources (workspace_id, id) ON DELETE SET NULL (source_id),
  CONSTRAINT leads_owner_fk FOREIGN KEY (workspace_id, owner_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (owner_id),
  CONSTRAINT leads_territory_fk FOREIGN KEY (workspace_id, territory_id)
    REFERENCES crm.territories (workspace_id, id) ON DELETE SET NULL (territory_id),
  CONSTRAINT leads_discard_reason_fk FOREIGN KEY (workspace_id, discard_reason_id)
    REFERENCES crm.loss_reasons (workspace_id, id) ON DELETE RESTRICT
  -- leads_converted_deal_fk is added below, once crm.deals exists
);
CREATE TRIGGER leads_discard_reason_kind BEFORE INSERT OR UPDATE OF discard_reason_id ON crm.leads
  FOR EACH ROW EXECUTE FUNCTION crm.check_loss_reason_kind('discard_reason_id', 'lead');
CREATE INDEX idx_leads_person ON crm.leads (workspace_id, person_id) WHERE person_id IS NOT NULL;
CREATE INDEX idx_leads_company ON crm.leads (workspace_id, company_id) WHERE company_id IS NOT NULL;
CREATE INDEX idx_leads_source ON crm.leads (workspace_id, source_id) WHERE source_id IS NOT NULL;
CREATE INDEX idx_leads_owner ON crm.leads (workspace_id, owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX idx_leads_territory ON crm.leads (workspace_id, territory_id) WHERE territory_id IS NOT NULL;
CREATE INDEX idx_leads_discard_reason ON crm.leads (workspace_id, discard_reason_id) WHERE discard_reason_id IS NOT NULL;
CREATE INDEX idx_leads_converted_deal ON crm.leads (workspace_id, converted_deal_id) WHERE converted_deal_id IS NOT NULL;
CREATE INDEX idx_leads_active_status ON crm.leads (workspace_id, status, next_action_at) WHERE archived_at IS NULL;
CREATE INDEX idx_leads_search ON crm.leads USING gin (search);
COMMENT ON TABLE crm.leads IS 'PRD: §11 Lead, LE-01 to LE-12. Score 0-100, next action required while open, discard reason required when discarded, a person or a company required.';

CREATE TABLE crm.lead_scores (
  id           uuid        NOT NULL DEFAULT gen_random_uuid(),
  workspace_id uuid        NOT NULL DEFAULT crm.current_workspace_id(),
  lead_id      uuid        NOT NULL,
  score        integer     NOT NULL,
  factors      jsonb       NOT NULL DEFAULT '{}',
  rule_version integer,
  computed_at  timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lead_scores_pkey PRIMARY KEY (id),
  CONSTRAINT lead_scores_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT lead_scores_score_check CHECK (score >= 0 AND score <= 100),
  CONSTRAINT lead_scores_rule_version_check CHECK (rule_version IS NULL OR rule_version >= 1),
  CONSTRAINT lead_scores_lead_fk FOREIGN KEY (workspace_id, lead_id)
    REFERENCES crm.leads (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_lead_scores_lead ON crm.lead_scores (workspace_id, lead_id, computed_at DESC);
COMMENT ON TABLE crm.lead_scores IS 'PRD: LE-02. Append-only history of lead score computations with the factors and rule version that explain each score.';

-- ---------------------------------------------------------------------------
-- Pipelines and stages
-- ---------------------------------------------------------------------------
CREATE TABLE crm.pipelines (
  LIKE crm._base INCLUDING DEFAULTS,
  name        text    NOT NULL,
  product_id  uuid,
  is_default  boolean NOT NULL DEFAULT false,
  archived_at timestamptz,
  CONSTRAINT pipelines_pkey PRIMARY KEY (id),
  CONSTRAINT pipelines_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT pipelines_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT pipelines_product_fk FOREIGN KEY (workspace_id, product_id)
    REFERENCES crm.products (workspace_id, id) ON DELETE SET NULL (product_id)
);
CREATE UNIQUE INDEX uq_pipelines_name ON crm.pipelines (workspace_id, lower(name)) WHERE archived_at IS NULL;
CREATE UNIQUE INDEX uq_pipelines_default ON crm.pipelines (workspace_id) WHERE is_default AND archived_at IS NULL;
CREATE INDEX idx_pipelines_product ON crm.pipelines (workspace_id, product_id) WHERE product_id IS NOT NULL;
COMMENT ON TABLE crm.pipelines IS 'PRD: §11 Pipeline, PI-01. Sales pipelines (optionally per product); at most one active default per workspace.';

CREATE TABLE crm.pipeline_stages (
  LIKE crm._base INCLUDING DEFAULTS,
  pipeline_id         uuid          NOT NULL,
  name                text          NOT NULL,
  position            integer       NOT NULL,
  kind                text          NOT NULL DEFAULT 'open',
  default_probability numeric(5, 2) NOT NULL DEFAULT 0,
  CONSTRAINT pipeline_stages_pkey PRIMARY KEY (id),
  CONSTRAINT pipeline_stages_ws_id_key UNIQUE (workspace_id, id),
  -- lets deals prove that the stage belongs to the stated pipeline
  CONSTRAINT pipeline_stages_ws_pipeline_id_key UNIQUE (workspace_id, pipeline_id, id),
  -- PI-02: stable order inside a pipeline; deferred so stages can be reordered/swapped in one transaction
  CONSTRAINT pipeline_stages_position_key UNIQUE (workspace_id, pipeline_id, position) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT pipeline_stages_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT pipeline_stages_position_check CHECK (position >= 0),
  CONSTRAINT pipeline_stages_kind_check CHECK (kind IN ('open', 'won', 'lost')),
  CONSTRAINT pipeline_stages_probability_check CHECK (default_probability >= 0 AND default_probability <= 100),
  CONSTRAINT pipeline_stages_pipeline_fk FOREIGN KEY (workspace_id, pipeline_id)
    REFERENCES crm.pipelines (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_pipeline_stages_name ON crm.pipeline_stages (workspace_id, pipeline_id, lower(name));
COMMENT ON TABLE crm.pipeline_stages IS 'PRD: §11 PipelineStage, PI-02. Ordered stages of a pipeline (open/won/lost); (pipeline, position) unique and DEFERRABLE INITIALLY DEFERRED.';

-- ---------------------------------------------------------------------------
-- Deals
-- ---------------------------------------------------------------------------
CREATE TABLE crm.deals (
  LIKE crm._base INCLUDING DEFAULTS,
  title             text           NOT NULL,
  description       text,
  pipeline_id       uuid           NOT NULL,
  stage_id          uuid           NOT NULL,
  company_id        uuid           NOT NULL,
  primary_person_id uuid,
  lead_id           uuid,
  owner_id          uuid,
  amount            numeric(18, 2) NOT NULL DEFAULT 0,
  currency          char(3)        NOT NULL DEFAULT 'COP',
  probability       numeric(5, 2)  NOT NULL DEFAULT 0,
  expected_close_on date,
  status            text           NOT NULL DEFAULT 'open',
  closed_at         timestamptz,
  loss_reason_id    uuid,
  product_id        uuid,
  archived_at       timestamptz,
  search            tsvector GENERATED ALWAYS AS (
    to_tsvector('simple'::regconfig, coalesce(title, '') || ' ' || coalesce(description, ''))
  ) STORED,
  CONSTRAINT deals_pkey PRIMARY KEY (id),
  CONSTRAINT deals_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT deals_title_check CHECK (btrim(title) <> ''),
  CONSTRAINT deals_amount_check CHECK (amount >= 0),
  CONSTRAINT deals_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT deals_probability_check CHECK (probability >= 0 AND probability <= 100),
  CONSTRAINT deals_status_check CHECK (status IN ('open', 'won', 'lost')),
  -- PI-11: won/lost carry the closing instant (and only closed deals have one); lost carries a reason
  CONSTRAINT deals_closed_check CHECK ((status = 'open') = (closed_at IS NULL)),
  CONSTRAINT deals_loss_reason_check CHECK (status <> 'lost' OR loss_reason_id IS NOT NULL),
  -- the stage must belong to the stated pipeline (this also proves the pipeline exists in the tenant)
  CONSTRAINT deals_stage_fk FOREIGN KEY (workspace_id, pipeline_id, stage_id)
    REFERENCES crm.pipeline_stages (workspace_id, pipeline_id, id) ON DELETE RESTRICT,
  CONSTRAINT deals_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT deals_primary_person_fk FOREIGN KEY (workspace_id, primary_person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE SET NULL (primary_person_id),
  CONSTRAINT deals_lead_fk FOREIGN KEY (workspace_id, lead_id)
    REFERENCES crm.leads (workspace_id, id) ON DELETE SET NULL (lead_id),
  CONSTRAINT deals_owner_fk FOREIGN KEY (workspace_id, owner_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (owner_id),
  CONSTRAINT deals_loss_reason_fk FOREIGN KEY (workspace_id, loss_reason_id)
    REFERENCES crm.loss_reasons (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT deals_product_fk FOREIGN KEY (workspace_id, product_id)
    REFERENCES crm.products (workspace_id, id) ON DELETE SET NULL (product_id)
);
CREATE TRIGGER deals_loss_reason_kind BEFORE INSERT OR UPDATE OF loss_reason_id ON crm.deals
  FOR EACH ROW EXECUTE FUNCTION crm.check_loss_reason_kind('loss_reason_id', 'deal');
CREATE INDEX idx_deals_stage ON crm.deals (workspace_id, pipeline_id, stage_id);
CREATE INDEX idx_deals_company ON crm.deals (workspace_id, company_id);
CREATE INDEX idx_deals_primary_person ON crm.deals (workspace_id, primary_person_id) WHERE primary_person_id IS NOT NULL;
CREATE INDEX idx_deals_lead ON crm.deals (workspace_id, lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX idx_deals_owner ON crm.deals (workspace_id, owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX idx_deals_loss_reason ON crm.deals (workspace_id, loss_reason_id) WHERE loss_reason_id IS NOT NULL;
CREATE INDEX idx_deals_product ON crm.deals (workspace_id, product_id) WHERE product_id IS NOT NULL;
CREATE INDEX idx_deals_open ON crm.deals (workspace_id, expected_close_on) WHERE status = 'open' AND archived_at IS NULL;
CREATE INDEX idx_deals_search ON crm.deals USING gin (search);
COMMENT ON TABLE crm.deals IS 'PRD: §11 Deal, PI-03 to PI-14. Opportunities in a pipeline stage; won/lost requires closed_at, lost requires a loss reason; the stage must belong to the pipeline.';

-- Lead conversion link (circular with deals.lead_id): added now that deals exists.
ALTER TABLE crm.leads
  ADD CONSTRAINT leads_converted_deal_fk FOREIGN KEY (workspace_id, converted_deal_id)
    REFERENCES crm.deals (workspace_id, id) ON DELETE RESTRICT;

-- Stage movements: append-only event table (no updated_at, no revision).
CREATE TABLE crm.deal_stage_history (
  id            uuid        NOT NULL DEFAULT gen_random_uuid(),
  workspace_id  uuid        NOT NULL DEFAULT crm.current_workspace_id(),
  deal_id       uuid        NOT NULL,
  from_stage_id uuid,
  to_stage_id   uuid        NOT NULL,
  changed_by    uuid,
  changed_at    timestamptz NOT NULL DEFAULT now(),
  reason        text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deal_stage_history_pkey PRIMARY KEY (id),
  CONSTRAINT deal_stage_history_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT deal_stage_history_move_check CHECK (from_stage_id IS DISTINCT FROM to_stage_id),
  -- history is never lost with its deal or stages (deals and stages are archived, not deleted)
  CONSTRAINT deal_stage_history_deal_fk FOREIGN KEY (workspace_id, deal_id)
    REFERENCES crm.deals (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT deal_stage_history_from_fk FOREIGN KEY (workspace_id, from_stage_id)
    REFERENCES crm.pipeline_stages (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT deal_stage_history_to_fk FOREIGN KEY (workspace_id, to_stage_id)
    REFERENCES crm.pipeline_stages (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT deal_stage_history_changed_by_fk FOREIGN KEY (workspace_id, changed_by)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (changed_by)
);
CREATE INDEX idx_deal_stage_history_deal ON crm.deal_stage_history (workspace_id, deal_id, changed_at DESC);
CREATE INDEX idx_deal_stage_history_from ON crm.deal_stage_history (workspace_id, from_stage_id) WHERE from_stage_id IS NOT NULL;
CREATE INDEX idx_deal_stage_history_to ON crm.deal_stage_history (workspace_id, to_stage_id);
CREATE INDEX idx_deal_stage_history_changed_by ON crm.deal_stage_history (workspace_id, changed_by) WHERE changed_by IS NOT NULL;
COMMENT ON TABLE crm.deal_stage_history IS 'PRD: PI-10, PI-12. Append-only history of deal stage movements (who, when, from/to) used for time-in-stage and funnel metrics.';

CREATE TABLE crm.deal_items (
  LIKE crm._base INCLUDING DEFAULTS,
  deal_id      uuid           NOT NULL,
  product_id   uuid           NOT NULL,
  plan_id      uuid,
  offer_id     uuid,
  quantity     numeric(12, 3) NOT NULL DEFAULT 1,
  unit_price   numeric(18, 2) NOT NULL DEFAULT 0,
  discount_pct numeric(5, 2)  NOT NULL DEFAULT 0,
  currency     char(3)        NOT NULL DEFAULT 'COP',
  CONSTRAINT deal_items_pkey PRIMARY KEY (id),
  CONSTRAINT deal_items_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT deal_items_quantity_check CHECK (quantity > 0),
  CONSTRAINT deal_items_unit_price_check CHECK (unit_price >= 0),
  CONSTRAINT deal_items_discount_check CHECK (discount_pct >= 0 AND discount_pct <= 100),
  CONSTRAINT deal_items_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT deal_items_deal_fk FOREIGN KEY (workspace_id, deal_id)
    REFERENCES crm.deals (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT deal_items_product_fk FOREIGN KEY (workspace_id, product_id)
    REFERENCES crm.products (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT deal_items_plan_fk FOREIGN KEY (workspace_id, product_id, plan_id)
    REFERENCES crm.plans (workspace_id, product_id, id) ON DELETE SET NULL (plan_id),
  CONSTRAINT deal_items_offer_fk FOREIGN KEY (workspace_id, offer_id)
    REFERENCES crm.offers (workspace_id, id) ON DELETE SET NULL (offer_id)
);
CREATE INDEX idx_deal_items_deal ON crm.deal_items (workspace_id, deal_id);
CREATE INDEX idx_deal_items_product ON crm.deal_items (workspace_id, product_id);
CREATE INDEX idx_deal_items_plan ON crm.deal_items (workspace_id, product_id, plan_id) WHERE plan_id IS NOT NULL;
CREATE INDEX idx_deal_items_offer ON crm.deal_items (workspace_id, offer_id) WHERE offer_id IS NOT NULL;
COMMENT ON TABLE crm.deal_items IS 'PRD: PI-06, PI-07. Products/plans/offers negotiated in a deal with quantity, unit price and discount; the plan must belong to the product.';

-- ---------------------------------------------------------------------------
-- Proposals and discount approvals
-- ---------------------------------------------------------------------------
CREATE TABLE crm.proposals (
  LIKE crm._base INCLUDING DEFAULTS,
  deal_id     uuid           NOT NULL,
  number      text           NOT NULL,
  version     integer        NOT NULL DEFAULT 1,
  status      text           NOT NULL DEFAULT 'draft',
  total       numeric(18, 2) NOT NULL DEFAULT 0,
  currency    char(3)        NOT NULL DEFAULT 'COP',
  valid_until date,
  sent_at     timestamptz,
  archived_at timestamptz,
  CONSTRAINT proposals_pkey PRIMARY KEY (id),
  CONSTRAINT proposals_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT proposals_ws_number_version_key UNIQUE (workspace_id, number, version),
  CONSTRAINT proposals_number_check CHECK (btrim(number) <> ''),
  CONSTRAINT proposals_version_check CHECK (version >= 1),
  CONSTRAINT proposals_status_check CHECK (status IN ('draft', 'sent', 'accepted', 'rejected', 'expired')),
  CONSTRAINT proposals_total_check CHECK (total >= 0),
  CONSTRAINT proposals_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT proposals_sent_check CHECK (status NOT IN ('sent', 'accepted') OR sent_at IS NOT NULL),
  -- proposals are commercial documents: never lost with their deal
  CONSTRAINT proposals_deal_fk FOREIGN KEY (workspace_id, deal_id)
    REFERENCES crm.deals (workspace_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_proposals_deal ON crm.proposals (workspace_id, deal_id);
COMMENT ON TABLE crm.proposals IS 'PRD: PI-09. Versioned commercial proposals of a deal; number+version unique per workspace.';

CREATE TABLE crm.proposal_items (
  LIKE crm._base INCLUDING DEFAULTS,
  proposal_id  uuid           NOT NULL,
  product_id   uuid,
  plan_id      uuid,
  description  text           NOT NULL,
  quantity     numeric(12, 3) NOT NULL DEFAULT 1,
  unit_price   numeric(18, 2) NOT NULL DEFAULT 0,
  discount_pct numeric(5, 2)  NOT NULL DEFAULT 0,
  CONSTRAINT proposal_items_pkey PRIMARY KEY (id),
  CONSTRAINT proposal_items_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT proposal_items_description_check CHECK (btrim(description) <> ''),
  CONSTRAINT proposal_items_quantity_check CHECK (quantity > 0),
  CONSTRAINT proposal_items_unit_price_check CHECK (unit_price >= 0),
  CONSTRAINT proposal_items_discount_check CHECK (discount_pct >= 0 AND discount_pct <= 100),
  -- a plan always names its product (keeps the product/plan match enforceable)
  CONSTRAINT proposal_items_plan_product_check CHECK (plan_id IS NULL OR product_id IS NOT NULL),
  CONSTRAINT proposal_items_proposal_fk FOREIGN KEY (workspace_id, proposal_id)
    REFERENCES crm.proposals (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT proposal_items_product_fk FOREIGN KEY (workspace_id, product_id)
    REFERENCES crm.products (workspace_id, id) ON DELETE SET NULL (product_id),
  CONSTRAINT proposal_items_plan_fk FOREIGN KEY (workspace_id, product_id, plan_id)
    REFERENCES crm.plans (workspace_id, product_id, id) ON DELETE SET NULL (plan_id)
);
CREATE INDEX idx_proposal_items_proposal ON crm.proposal_items (workspace_id, proposal_id);
CREATE INDEX idx_proposal_items_product ON crm.proposal_items (workspace_id, product_id) WHERE product_id IS NOT NULL;
CREATE INDEX idx_proposal_items_plan ON crm.proposal_items (workspace_id, product_id, plan_id) WHERE plan_id IS NOT NULL;
COMMENT ON TABLE crm.proposal_items IS 'PRD: PI-09. Line items of a proposal (catalog product/plan or free-text description).';

CREATE TABLE crm.proposal_approvals (
  LIKE crm._base INCLUDING DEFAULTS,
  proposal_id  uuid          NOT NULL,
  requested_by uuid          NOT NULL,
  approver_id  uuid,
  discount_pct numeric(5, 2) NOT NULL,
  reason       text,
  status       text          NOT NULL DEFAULT 'pending',
  decided_at   timestamptz,
  CONSTRAINT proposal_approvals_pkey PRIMARY KEY (id),
  CONSTRAINT proposal_approvals_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT proposal_approvals_discount_check CHECK (discount_pct >= 0 AND discount_pct <= 100),
  CONSTRAINT proposal_approvals_status_check CHECK (status IN ('pending', 'approved', 'rejected')),
  CONSTRAINT proposal_approvals_decided_check CHECK (status = 'pending' OR decided_at IS NOT NULL),
  CONSTRAINT proposal_approvals_proposal_fk FOREIGN KEY (workspace_id, proposal_id)
    REFERENCES crm.proposals (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT proposal_approvals_requested_by_fk FOREIGN KEY (workspace_id, requested_by)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT proposal_approvals_approver_fk FOREIGN KEY (workspace_id, approver_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (approver_id)
);
CREATE INDEX idx_proposal_approvals_proposal ON crm.proposal_approvals (workspace_id, proposal_id);
CREATE INDEX idx_proposal_approvals_requested_by ON crm.proposal_approvals (workspace_id, requested_by);
CREATE INDEX idx_proposal_approvals_approver ON crm.proposal_approvals (workspace_id, approver_id) WHERE approver_id IS NOT NULL;
CREATE INDEX idx_proposal_approvals_pending ON crm.proposal_approvals (workspace_id, created_at) WHERE status = 'pending';
COMMENT ON TABLE crm.proposal_approvals IS 'PRD: §7 discounts.approve, PI-08. Discount approval requests on a proposal: who asked, who decided and when.';
