-- NDcrm+ data model, part 6: customers (post-sale), subscription references,
-- health scores, revenue events, commissions, sales goals and capacity plans.
--
-- Domain file: tables, constraints, indexes, comments and domain functions only.
-- RLS, grants, touch/audit triggers and FKs to crm.workspaces are applied by the
-- hardening migration. Every reference stays inside one tenant (composite FKs);
-- user references go through crm.memberships (C9).
--
-- PRD §5.9: billing, collections, recurring revenue, commissions and projections
-- are kept apart. Revenue facts live in crm.revenue_events (never a commission
-- kind); commissions are a separate table derived from them; estimates live in
-- crm.capacity_plans (is_estimate) and in unconfirmed revenue events.

-- ---------------------------------------------------------------------------
-- Customers (a company that bought a product)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.customers (
  LIKE crm._base INCLUDING DEFAULTS,
  company_id    uuid        NOT NULL,
  product_id    uuid,
  status        text        NOT NULL DEFAULT 'onboarding',
  contracted_at timestamptz,
  activated_at  timestamptz,
  onboarded_at  timestamptz,
  cancelled_at  timestamptz,
  owner_id      uuid,
  archived_at   timestamptz,
  CONSTRAINT customers_pkey PRIMARY KEY (id),
  CONSTRAINT customers_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT customers_status_check CHECK (status IN ('onboarding', 'active', 'at_risk', 'churned', 'recovered')),
  -- CS-05: a churned customer always says when it left
  CONSTRAINT customers_churn_check CHECK (status <> 'churned' OR cancelled_at IS NOT NULL),
  CONSTRAINT customers_dates_check CHECK (
    (activated_at IS NULL OR contracted_at IS NULL OR activated_at >= contracted_at)
    AND (cancelled_at IS NULL OR contracted_at IS NULL OR cancelled_at >= contracted_at)
  ),
  CONSTRAINT customers_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT customers_product_fk FOREIGN KEY (workspace_id, product_id)
    REFERENCES crm.products (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT customers_owner_fk FOREIGN KEY (workspace_id, owner_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (owner_id)
);
-- CS-01: one live customer per (company, product); NULL product counts as one value.
-- A churned or archived customer frees the slot so the company can come back.
CREATE UNIQUE INDEX uq_customers_active ON crm.customers (
  workspace_id, company_id, coalesce(product_id, '00000000-0000-0000-0000-000000000000'::uuid)
) WHERE archived_at IS NULL AND status <> 'churned';
CREATE INDEX idx_customers_company ON crm.customers (workspace_id, company_id);
CREATE INDEX idx_customers_product ON crm.customers (workspace_id, product_id) WHERE product_id IS NOT NULL;
CREATE INDEX idx_customers_owner ON crm.customers (workspace_id, owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX idx_customers_status ON crm.customers (workspace_id, status) WHERE archived_at IS NULL;
COMMENT ON TABLE crm.customers IS 'PRD: §11 Customer, CS-01 to CS-05, CS-09, CS-11. A company that contracted a product (status onboarding/active/at_risk/churned/recovered); one live customer per company and product; churned requires cancelled_at; archived instead of deleted.';

-- ---------------------------------------------------------------------------
-- Subscription references (what the billing system says; we mirror, not bill)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.subscription_references (
  LIKE crm._base INCLUDING DEFAULTS,
  customer_id              uuid           NOT NULL,
  integration_id           uuid           NOT NULL,
  external_subscription_id text           NOT NULL,
  plan_id                  uuid,
  status                   text           NOT NULL DEFAULT 'active',
  trial_ends_at            timestamptz,
  current_period_start     timestamptz,
  current_period_end       timestamptz,
  renewal_at               timestamptz,
  cancelled_at             timestamptz,
  mrr                      numeric(18, 2) NOT NULL DEFAULT 0,
  currency                 char(3)        NOT NULL DEFAULT 'COP',
  last_synced_at           timestamptz,
  CONSTRAINT subscription_references_pkey PRIMARY KEY (id),
  CONSTRAINT subscription_references_ws_id_key UNIQUE (workspace_id, id),
  -- §12 idempotency: an external subscription is mirrored once per integration
  CONSTRAINT subscription_references_external_key UNIQUE (workspace_id, integration_id, external_subscription_id),
  CONSTRAINT subscription_references_external_id_check CHECK (btrim(external_subscription_id) <> ''),
  CONSTRAINT subscription_references_status_check CHECK (status IN ('trial', 'active', 'past_due', 'paused', 'cancelled')),
  CONSTRAINT subscription_references_cancelled_check CHECK (status <> 'cancelled' OR cancelled_at IS NOT NULL),
  CONSTRAINT subscription_references_period_check CHECK (
    current_period_start IS NULL OR current_period_end IS NULL OR current_period_end >= current_period_start
  ),
  CONSTRAINT subscription_references_mrr_check CHECK (mrr >= 0),
  CONSTRAINT subscription_references_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT subscription_references_customer_fk FOREIGN KEY (workspace_id, customer_id)
    REFERENCES crm.customers (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT subscription_references_integration_fk FOREIGN KEY (workspace_id, integration_id)
    REFERENCES crm.integrations (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT subscription_references_plan_fk FOREIGN KEY (workspace_id, plan_id)
    REFERENCES crm.plans (workspace_id, id) ON DELETE SET NULL (plan_id)
);
CREATE INDEX idx_subscription_references_customer ON crm.subscription_references (workspace_id, customer_id);
CREATE INDEX idx_subscription_references_plan ON crm.subscription_references (workspace_id, plan_id) WHERE plan_id IS NOT NULL;
CREATE INDEX idx_subscription_references_renewal ON crm.subscription_references (workspace_id, renewal_at) WHERE status IN ('trial', 'active', 'past_due');
COMMENT ON TABLE crm.subscription_references IS 'PRD: CS-04, CS-05, §12. Read-only mirror of a subscription held by an external billing system; unique per (integration, external id); mrr is a reference value, not an invoice.';

-- ---------------------------------------------------------------------------
-- Health scores (append-only history per customer)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.health_scores (
  id           uuid        NOT NULL DEFAULT gen_random_uuid(),
  workspace_id uuid        NOT NULL DEFAULT crm.current_workspace_id(),
  customer_id  uuid        NOT NULL,
  score        integer     NOT NULL,
  band         text        NOT NULL,
  factors      jsonb       NOT NULL DEFAULT '{}',
  computed_at  timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT health_scores_pkey PRIMARY KEY (id),
  CONSTRAINT health_scores_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT health_scores_score_check CHECK (score >= 0 AND score <= 100),
  CONSTRAINT health_scores_band_check CHECK (band IN ('healthy', 'watch', 'at_risk', 'critical')),
  CONSTRAINT health_scores_customer_fk FOREIGN KEY (workspace_id, customer_id)
    REFERENCES crm.customers (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_health_scores_customer ON crm.health_scores (workspace_id, customer_id, computed_at DESC);
COMMENT ON TABLE crm.health_scores IS 'PRD: CS-12. Append-only customer health history: score 0-100, band (healthy/watch/at_risk/critical) and the factors that explain it.';

-- ---------------------------------------------------------------------------
-- Revenue events (facts; commissions and projections are NOT revenue kinds)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.revenue_events (
  LIKE crm._base INCLUDING DEFAULTS,
  kind                  text           NOT NULL,
  amount                numeric(18, 2) NOT NULL,
  currency              char(3)        NOT NULL DEFAULT 'COP',
  occurred_at           timestamptz    NOT NULL DEFAULT now(),
  confirmed             boolean        NOT NULL DEFAULT false,
  product_id            uuid,
  plan_id               uuid,
  customer_id           uuid,
  company_id            uuid,
  deal_id               uuid,
  seller_id             uuid,
  source_integration_id uuid,
  external_id           text,
  CONSTRAINT revenue_events_pkey PRIMARY KEY (id),
  CONSTRAINT revenue_events_ws_id_key UNIQUE (workspace_id, id),
  -- §5.9: billing, collections, recurring revenue and adjustments stay separate; commissions are not revenue
  CONSTRAINT revenue_events_kind_check CHECK (
    kind IN ('billing', 'collection', 'recurring', 'transactional', 'adjustment', 'refund')
  ),
  -- only an adjustment may be negative; a refund records the (positive) amount returned
  CONSTRAINT revenue_events_amount_check CHECK (kind = 'adjustment' OR amount >= 0),
  CONSTRAINT revenue_events_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT revenue_events_external_id_check CHECK (external_id IS NULL OR btrim(external_id) <> ''),
  -- an external id only makes sense next to the integration that issued it
  CONSTRAINT revenue_events_external_source_check CHECK (external_id IS NULL OR source_integration_id IS NOT NULL),
  CONSTRAINT revenue_events_plan_product_check CHECK (plan_id IS NULL OR product_id IS NOT NULL),
  CONSTRAINT revenue_events_product_fk FOREIGN KEY (workspace_id, product_id)
    REFERENCES crm.products (workspace_id, id) ON DELETE RESTRICT,
  -- the plan, when present, must belong to the stated product
  CONSTRAINT revenue_events_plan_fk FOREIGN KEY (workspace_id, product_id, plan_id)
    REFERENCES crm.plans (workspace_id, product_id, id) ON DELETE RESTRICT,
  CONSTRAINT revenue_events_customer_fk FOREIGN KEY (workspace_id, customer_id)
    REFERENCES crm.customers (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT revenue_events_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT revenue_events_deal_fk FOREIGN KEY (workspace_id, deal_id)
    REFERENCES crm.deals (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT revenue_events_seller_fk FOREIGN KEY (workspace_id, seller_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (seller_id),
  CONSTRAINT revenue_events_source_fk FOREIGN KEY (workspace_id, source_integration_id)
    REFERENCES crm.integrations (workspace_id, id) ON DELETE RESTRICT
);
-- §12 idempotency: re-delivering the same external event never duplicates revenue
CREATE UNIQUE INDEX uq_revenue_events_external ON crm.revenue_events (workspace_id, source_integration_id, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX idx_revenue_events_product ON crm.revenue_events (workspace_id, product_id, plan_id) WHERE product_id IS NOT NULL;
CREATE INDEX idx_revenue_events_customer ON crm.revenue_events (workspace_id, customer_id) WHERE customer_id IS NOT NULL;
CREATE INDEX idx_revenue_events_company ON crm.revenue_events (workspace_id, company_id) WHERE company_id IS NOT NULL;
CREATE INDEX idx_revenue_events_deal ON crm.revenue_events (workspace_id, deal_id) WHERE deal_id IS NOT NULL;
CREATE INDEX idx_revenue_events_seller ON crm.revenue_events (workspace_id, seller_id) WHERE seller_id IS NOT NULL;
CREATE INDEX idx_revenue_events_source ON crm.revenue_events (workspace_id, source_integration_id) WHERE source_integration_id IS NOT NULL;
CREATE INDEX idx_revenue_events_period ON crm.revenue_events (workspace_id, kind, occurred_at DESC);
COMMENT ON TABLE crm.revenue_events IS 'PRD: §11 RevenueEvent, RE-01 to RE-04, RE-06, §5.9. Revenue facts by kind (billing, collection, recurring, transactional, adjustment, refund); commissions and projections are never a kind; confirmed=false marks an unconfirmed (estimated) event; unique per (source integration, external id).';

-- ---------------------------------------------------------------------------
-- Commissions (derived from revenue, never mixed into it)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.commissions (
  LIKE crm._base INCLUDING DEFAULTS,
  revenue_event_id uuid,
  deal_id          uuid,
  seller_id        uuid           NOT NULL,
  rule_id          uuid,
  base_amount      numeric(18, 2) NOT NULL DEFAULT 0,
  rate_pct         numeric(5, 2),
  amount           numeric(18, 2) NOT NULL DEFAULT 0,
  currency         char(3)        NOT NULL DEFAULT 'COP',
  status           text           NOT NULL DEFAULT 'calculated',
  period           text,
  approved_by      uuid,
  approved_at      timestamptz,
  paid_at          timestamptz,
  CONSTRAINT commissions_pkey PRIMARY KEY (id),
  CONSTRAINT commissions_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT commissions_status_check CHECK (status IN ('calculated', 'approved', 'paid', 'void')),
  CONSTRAINT commissions_base_amount_check CHECK (base_amount >= 0),
  CONSTRAINT commissions_rate_check CHECK (rate_pct IS NULL OR (rate_pct >= 0 AND rate_pct <= 100)),
  CONSTRAINT commissions_amount_check CHECK (amount >= 0),
  CONSTRAINT commissions_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT commissions_period_check CHECK (period IS NULL OR period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  -- a commission is earned on a revenue event or on a deal
  CONSTRAINT commissions_source_check CHECK (revenue_event_id IS NOT NULL OR deal_id IS NOT NULL),
  -- approved and paid commissions say who approved and when; paid_at only exists for paid ones
  CONSTRAINT commissions_approval_check CHECK (
    status NOT IN ('approved', 'paid') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)
  ),
  CONSTRAINT commissions_paid_check CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
  CONSTRAINT commissions_revenue_event_fk FOREIGN KEY (workspace_id, revenue_event_id)
    REFERENCES crm.revenue_events (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT commissions_deal_fk FOREIGN KEY (workspace_id, deal_id)
    REFERENCES crm.deals (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT commissions_seller_fk FOREIGN KEY (workspace_id, seller_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT commissions_rule_fk FOREIGN KEY (workspace_id, rule_id)
    REFERENCES crm.commission_rules (workspace_id, id) ON DELETE RESTRICT,
  -- RESTRICT (not SET NULL): an approved commission must keep its approver
  CONSTRAINT commissions_approved_by_fk FOREIGN KEY (workspace_id, approved_by)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE RESTRICT
);
-- the same rule never pays the same seller twice for one revenue event (void ones do not count)
CREATE UNIQUE INDEX uq_commissions_event_seller_rule ON crm.commissions (
  workspace_id, revenue_event_id, seller_id, coalesce(rule_id, '00000000-0000-0000-0000-000000000000'::uuid)
) WHERE revenue_event_id IS NOT NULL AND status <> 'void';
CREATE INDEX idx_commissions_revenue_event ON crm.commissions (workspace_id, revenue_event_id) WHERE revenue_event_id IS NOT NULL;
CREATE INDEX idx_commissions_deal ON crm.commissions (workspace_id, deal_id) WHERE deal_id IS NOT NULL;
CREATE INDEX idx_commissions_seller ON crm.commissions (workspace_id, seller_id, period);
CREATE INDEX idx_commissions_rule ON crm.commissions (workspace_id, rule_id) WHERE rule_id IS NOT NULL;
CREATE INDEX idx_commissions_approved_by ON crm.commissions (workspace_id, approved_by) WHERE approved_by IS NOT NULL;
CREATE INDEX idx_commissions_status ON crm.commissions (workspace_id, status);

-- Status flow: calculated -> approved | void; approved -> paid | void; paid and void are final.
CREATE OR REPLACE FUNCTION crm.check_commission_status_flow() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('paid', 'void') THEN
    RAISE EXCEPTION 'commission % is % and cannot change', OLD.id, OLD.status USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'calculated' AND NEW.status IN ('approved', 'void'))
    OR (OLD.status = 'approved'   AND NEW.status IN ('paid', 'void'))
  ) THEN
    RAISE EXCEPTION 'commission status cannot go from % to %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
COMMENT ON FUNCTION crm.check_commission_status_flow() IS 'Trigger: enforces the commission status flow (calculated -> approved -> paid, void from calculated/approved) and freezes paid and void rows.';
CREATE TRIGGER commissions_status_flow BEFORE UPDATE ON crm.commissions
  FOR EACH ROW EXECUTE FUNCTION crm.check_commission_status_flow();
COMMENT ON TABLE crm.commissions IS 'PRD: §11 Commission, RE-05, §5.9. Seller commissions derived from a revenue event or deal and a commission rule; kept apart from revenue. Flow calculated -> approved -> paid (void from calculated/approved); approved needs approved_by and approved_at; paid needs paid_at; paid and void rows are frozen.';

-- ---------------------------------------------------------------------------
-- Sales goals
-- ---------------------------------------------------------------------------
CREATE TABLE crm.sales_goals (
  LIKE crm._base INCLUDING DEFAULTS,
  scope        text           NOT NULL,
  team_id      uuid,
  user_id      uuid,
  product_id   uuid,
  metric       text           NOT NULL,
  period_start date           NOT NULL,
  period_end   date           NOT NULL,
  target       numeric(18, 2) NOT NULL,
  currency     char(3)        NOT NULL DEFAULT 'COP',
  archived_at  timestamptz,
  CONSTRAINT sales_goals_pkey PRIMARY KEY (id),
  CONSTRAINT sales_goals_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT sales_goals_scope_check CHECK (scope IN ('workspace', 'team', 'user')),
  CONSTRAINT sales_goals_metric_check CHECK (metric IN ('revenue', 'deals_won', 'new_customers', 'demos')),
  CONSTRAINT sales_goals_period_check CHECK (period_end >= period_start),
  CONSTRAINT sales_goals_target_check CHECK (target >= 0),
  CONSTRAINT sales_goals_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  -- §5.1/§9: the scope decides which target column is filled
  CONSTRAINT sales_goals_scope_target_check CHECK (
    (scope = 'workspace' AND team_id IS NULL AND user_id IS NULL)
    OR (scope = 'team' AND team_id IS NOT NULL AND user_id IS NULL)
    OR (scope = 'user' AND user_id IS NOT NULL AND team_id IS NULL)
  ),
  -- RESTRICT (not SET NULL): clearing the target would break the scope rule
  CONSTRAINT sales_goals_team_fk FOREIGN KEY (workspace_id, team_id)
    REFERENCES crm.teams (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT sales_goals_user_fk FOREIGN KEY (workspace_id, user_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT sales_goals_product_fk FOREIGN KEY (workspace_id, product_id)
    REFERENCES crm.products (workspace_id, id) ON DELETE RESTRICT
);
-- one live goal per target, metric and period
CREATE UNIQUE INDEX uq_sales_goals_target ON crm.sales_goals (
  workspace_id, scope, metric, period_start, period_end,
  coalesce(team_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(user_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(product_id, '00000000-0000-0000-0000-000000000000'::uuid)
) WHERE archived_at IS NULL;
CREATE INDEX idx_sales_goals_team ON crm.sales_goals (workspace_id, team_id) WHERE team_id IS NOT NULL;
CREATE INDEX idx_sales_goals_user ON crm.sales_goals (workspace_id, user_id) WHERE user_id IS NOT NULL;
CREATE INDEX idx_sales_goals_product ON crm.sales_goals (workspace_id, product_id) WHERE product_id IS NOT NULL;
CREATE INDEX idx_sales_goals_period ON crm.sales_goals (workspace_id, period_start, period_end) WHERE archived_at IS NULL;
COMMENT ON TABLE crm.sales_goals IS 'PRD: §11 SalesGoal, CC-02, RE-07, §5.1. Goals for the workspace, a team or a user over a period; the scope decides whether team_id or user_id is set; period_end >= period_start; archived instead of deleted.';

-- ---------------------------------------------------------------------------
-- Capacity plans (commercial capacity ESTIMATES, never actual results)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.capacity_plans (
  LIKE crm._base INCLUDING DEFAULTS,
  name          text          NOT NULL,
  target_sales  integer       NOT NULL DEFAULT 0,
  close_rate    numeric(5, 2) NOT NULL DEFAULT 0,
  demo_rate     numeric(5, 2) NOT NULL DEFAULT 0,
  contact_rate  numeric(5, 2) NOT NULL DEFAULT 0,
  sellers       integer       NOT NULL DEFAULT 1,
  working_days  integer       NOT NULL DEFAULT 20,
  hours_per_day numeric(4, 2) NOT NULL DEFAULT 8,
  results       jsonb         NOT NULL DEFAULT '{}',
  is_estimate   boolean       NOT NULL DEFAULT true,
  archived_at   timestamptz,
  CONSTRAINT capacity_plans_pkey PRIMARY KEY (id),
  CONSTRAINT capacity_plans_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT capacity_plans_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT capacity_plans_target_check CHECK (target_sales >= 0),
  -- rates are percentages (0-100), like every other percentage in the model (S7)
  CONSTRAINT capacity_plans_close_rate_check CHECK (close_rate >= 0 AND close_rate <= 100),
  CONSTRAINT capacity_plans_demo_rate_check CHECK (demo_rate >= 0 AND demo_rate <= 100),
  CONSTRAINT capacity_plans_contact_rate_check CHECK (contact_rate >= 0 AND contact_rate <= 100),
  CONSTRAINT capacity_plans_sellers_check CHECK (sellers >= 0),
  CONSTRAINT capacity_plans_working_days_check CHECK (working_days >= 0 AND working_days <= 366),
  CONSTRAINT capacity_plans_hours_check CHECK (hours_per_day > 0 AND hours_per_day <= 24)
);
CREATE INDEX idx_capacity_plans_active ON crm.capacity_plans (workspace_id, created_at DESC) WHERE archived_at IS NULL;
COMMENT ON TABLE crm.capacity_plans IS 'PRD: §9 capacity planning. Commercial capacity estimates (rates are percentages 0-100); is_estimate defaults to true so estimates stay apart from actual results.';
