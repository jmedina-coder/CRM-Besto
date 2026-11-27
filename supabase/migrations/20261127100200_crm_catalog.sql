-- NDcrm+ data model, part 4: catalog (products, plans, offers, versioned price
-- lists and commission rules).
--
-- Domain file: tables, constraints, indexes and comments only. RLS, grants,
-- touch/audit triggers and FKs to crm.workspaces are applied by the hardening
-- migration. Every reference stays inside one tenant (composite FKs); user
-- references go through crm.memberships (C9).

-- ---------------------------------------------------------------------------
-- Products and plans
-- ---------------------------------------------------------------------------
CREATE TABLE crm.products (
  LIKE crm._base INCLUDING DEFAULTS,
  code        text NOT NULL,
  name        text NOT NULL,
  kind        text NOT NULL DEFAULT 'subscription',
  status      text NOT NULL DEFAULT 'active',
  description text,
  archived_at timestamptz,
  CONSTRAINT products_pkey PRIMARY KEY (id),
  CONSTRAINT products_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT products_ws_code_key UNIQUE (workspace_id, code),
  CONSTRAINT products_code_check CHECK (btrim(code) <> ''),
  CONSTRAINT products_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT products_kind_check CHECK (kind IN ('subscription', 'transactional', 'service', 'logistics', 'other')),
  CONSTRAINT products_status_check CHECK (status IN ('draft', 'active', 'retired'))
);
CREATE INDEX idx_products_active ON crm.products (workspace_id, kind) WHERE archived_at IS NULL;
COMMENT ON TABLE crm.products IS 'PRD: §11 Product, §8. Sellable products (subscription, transactional, service, logistics); code unique per workspace; archived instead of deleted.';

CREATE TABLE crm.plans (
  LIKE crm._base INCLUDING DEFAULTS,
  product_id     uuid    NOT NULL,
  code           text    NOT NULL,
  name           text    NOT NULL,
  billing_period text    NOT NULL DEFAULT 'monthly',
  trial_days     integer NOT NULL DEFAULT 0,
  status         text    NOT NULL DEFAULT 'active',
  archived_at    timestamptz,
  CONSTRAINT plans_pkey PRIMARY KEY (id),
  CONSTRAINT plans_ws_id_key UNIQUE (workspace_id, id),
  -- lets offers, commission rules and deal/proposal items prove that a plan belongs to the stated product
  CONSTRAINT plans_ws_product_id_key UNIQUE (workspace_id, product_id, id),
  CONSTRAINT plans_ws_product_code_key UNIQUE (workspace_id, product_id, code),
  CONSTRAINT plans_code_check CHECK (btrim(code) <> ''),
  CONSTRAINT plans_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT plans_billing_period_check CHECK (
    billing_period IN ('monthly', 'quarterly', 'yearly', 'one_time', 'per_transaction')
  ),
  CONSTRAINT plans_trial_days_check CHECK (trial_days >= 0),
  CONSTRAINT plans_status_check CHECK (status IN ('draft', 'active', 'retired')),
  CONSTRAINT plans_product_fk FOREIGN KEY (workspace_id, product_id)
    REFERENCES crm.products (workspace_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_plans_product ON crm.plans (workspace_id, product_id) WHERE archived_at IS NULL;
COMMENT ON TABLE crm.plans IS 'PRD: §11 Plan, §8. Commercial plans of a product with billing period and trial days; code unique per product.';

-- ---------------------------------------------------------------------------
-- Offers (promotions, bundles, discounts)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.offers (
  LIKE crm._base INCLUDING DEFAULTS,
  product_id      uuid          NOT NULL,
  plan_id         uuid,
  name            text          NOT NULL,
  kind            text          NOT NULL DEFAULT 'promotion',
  discount_pct    numeric(5, 2),
  discount_amount numeric(18, 2),
  currency        char(3)       NOT NULL DEFAULT 'COP',
  valid_from      timestamptz   NOT NULL DEFAULT now(),
  valid_to        timestamptz,
  conditions      jsonb         NOT NULL DEFAULT '{}',
  archived_at     timestamptz,
  CONSTRAINT offers_pkey PRIMARY KEY (id),
  CONSTRAINT offers_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT offers_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT offers_kind_check CHECK (kind IN ('promotion', 'bundle', 'discount')),
  CONSTRAINT offers_discount_pct_check CHECK (discount_pct IS NULL OR (discount_pct >= 0 AND discount_pct <= 100)),
  CONSTRAINT offers_discount_amount_check CHECK (discount_amount IS NULL OR discount_amount >= 0),
  CONSTRAINT offers_discount_exclusive_check CHECK (discount_pct IS NULL OR discount_amount IS NULL),
  CONSTRAINT offers_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT offers_validity_check CHECK (valid_to IS NULL OR valid_to > valid_from),
  CONSTRAINT offers_product_fk FOREIGN KEY (workspace_id, product_id)
    REFERENCES crm.products (workspace_id, id) ON DELETE RESTRICT,
  -- the plan, when present, must belong to the same product
  CONSTRAINT offers_plan_fk FOREIGN KEY (workspace_id, product_id, plan_id)
    REFERENCES crm.plans (workspace_id, product_id, id) ON DELETE SET NULL (plan_id)
);
CREATE INDEX idx_offers_product ON crm.offers (workspace_id, product_id) WHERE archived_at IS NULL;
CREATE INDEX idx_offers_plan ON crm.offers (workspace_id, product_id, plan_id) WHERE plan_id IS NOT NULL;
COMMENT ON TABLE crm.offers IS 'PRD: §8, PI-07. Promotions, bundles and discounts of a product (optionally of one plan) with validity window and conditions.';

-- ---------------------------------------------------------------------------
-- Versioned prices: approved versions of a plan never overlap in time
-- ---------------------------------------------------------------------------
CREATE TABLE crm.price_versions (
  LIKE crm._base INCLUDING DEFAULTS,
  plan_id     uuid          NOT NULL,
  amount      numeric(18, 2) NOT NULL,
  currency    char(3)       NOT NULL DEFAULT 'COP',
  tax_rate    numeric(5, 2) NOT NULL DEFAULT 0,
  valid_from  timestamptz   NOT NULL,
  valid_to    timestamptz,
  status      text          NOT NULL DEFAULT 'draft',
  approved_by uuid,
  approved_at timestamptz,
  CONSTRAINT price_versions_pkey PRIMARY KEY (id),
  CONSTRAINT price_versions_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT price_versions_amount_check CHECK (amount >= 0),
  CONSTRAINT price_versions_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT price_versions_tax_rate_check CHECK (tax_rate >= 0 AND tax_rate <= 100),
  CONSTRAINT price_versions_validity_check CHECK (valid_to IS NULL OR valid_to > valid_from),
  CONSTRAINT price_versions_status_check CHECK (status IN ('draft', 'pending_approval', 'approved', 'retired')),
  CONSTRAINT price_versions_approved_check CHECK (status <> 'approved' OR approved_at IS NOT NULL),
  CONSTRAINT price_versions_plan_fk FOREIGN KEY (workspace_id, plan_id)
    REFERENCES crm.plans (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT price_versions_approved_by_fk FOREIGN KEY (workspace_id, approved_by)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (approved_by),
  -- §8 "tarifas versionadas": two approved prices of the same plan never apply at the same time
  CONSTRAINT price_versions_no_overlap EXCLUDE USING gist (
    workspace_id WITH =,
    plan_id WITH =,
    tstzrange(valid_from, valid_to) WITH &&
  ) WHERE (status = 'approved')
);
CREATE INDEX idx_price_versions_plan ON crm.price_versions (workspace_id, plan_id, valid_from DESC);
CREATE INDEX idx_price_versions_approved_by ON crm.price_versions (workspace_id, approved_by) WHERE approved_by IS NOT NULL;
COMMENT ON TABLE crm.price_versions IS 'PRD: §8 tarifas versionadas, §7 discounts.approve. Price history of a plan; approved versions never overlap (EXCLUDE gist); valid_to NULL means open ended.';

-- ---------------------------------------------------------------------------
-- Commission rules (versioned)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.commission_rules (
  LIKE crm._base INCLUDING DEFAULTS,
  product_id   uuid,
  plan_id      uuid,
  role_key     text,
  rate_pct     numeric(5, 2),
  fixed_amount numeric(18, 2),
  currency     char(3)     NOT NULL DEFAULT 'COP',
  valid_from   timestamptz NOT NULL DEFAULT now(),
  valid_to     timestamptz,
  status       text        NOT NULL DEFAULT 'draft',
  version      integer     NOT NULL DEFAULT 1,
  CONSTRAINT commission_rules_pkey PRIMARY KEY (id),
  CONSTRAINT commission_rules_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT commission_rules_rate_check CHECK (rate_pct IS NULL OR (rate_pct >= 0 AND rate_pct <= 100)),
  CONSTRAINT commission_rules_fixed_check CHECK (fixed_amount IS NULL OR fixed_amount >= 0),
  CONSTRAINT commission_rules_amount_required_check CHECK (rate_pct IS NOT NULL OR fixed_amount IS NOT NULL),
  CONSTRAINT commission_rules_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT commission_rules_validity_check CHECK (valid_to IS NULL OR valid_to > valid_from),
  CONSTRAINT commission_rules_status_check CHECK (status IN ('draft', 'active', 'retired')),
  CONSTRAINT commission_rules_version_check CHECK (version >= 1),
  -- a plan rule always names its product (keeps the product/plan match enforceable)
  CONSTRAINT commission_rules_plan_product_check CHECK (plan_id IS NULL OR product_id IS NOT NULL),
  CONSTRAINT commission_rules_product_fk FOREIGN KEY (workspace_id, product_id)
    REFERENCES crm.products (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT commission_rules_plan_fk FOREIGN KEY (workspace_id, product_id, plan_id)
    REFERENCES crm.plans (workspace_id, product_id, id) ON DELETE RESTRICT,
  -- roles are data: the key must exist in the same workspace; a used role cannot be dropped silently
  CONSTRAINT commission_rules_role_fk FOREIGN KEY (workspace_id, role_key)
    REFERENCES crm.roles (workspace_id, key) ON UPDATE CASCADE ON DELETE RESTRICT
);
CREATE INDEX idx_commission_rules_product ON crm.commission_rules (workspace_id, product_id) WHERE product_id IS NOT NULL;
CREATE INDEX idx_commission_rules_plan ON crm.commission_rules (workspace_id, product_id, plan_id) WHERE plan_id IS NOT NULL;
CREATE INDEX idx_commission_rules_role ON crm.commission_rules (workspace_id, role_key) WHERE role_key IS NOT NULL;
CREATE INDEX idx_commission_rules_active ON crm.commission_rules (workspace_id, valid_from DESC) WHERE status = 'active';
COMMENT ON TABLE crm.commission_rules IS 'PRD: §8, RE-05. Versioned commission rules by product, plan and role (rate_pct and/or fixed_amount); NULL scope means "any".';
