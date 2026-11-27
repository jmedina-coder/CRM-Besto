-- NDcrm+ data model, part 7: marketing (campaigns, costs, attribution,
-- referrals, QR codes and capture forms).
--
-- Domain file: tables, constraints, indexes and comments only. RLS, grants,
-- touch/audit triggers and FKs to crm.workspaces are applied by the hardening
-- migration. Every reference stays inside one tenant (composite FKs); user
-- references go through crm.memberships (C9).

-- ---------------------------------------------------------------------------
-- Campaigns
-- ---------------------------------------------------------------------------
CREATE TABLE crm.campaigns (
  LIKE crm._base INCLUDING DEFAULTS,
  name         text           NOT NULL,
  channel      text           NOT NULL DEFAULT 'other',
  status       text           NOT NULL DEFAULT 'draft',
  budget       numeric(18, 2) NOT NULL DEFAULT 0,
  currency     char(3)        NOT NULL DEFAULT 'COP',
  starts_on    date,
  ends_on      date,
  utm_source   text,
  utm_medium   text,
  utm_campaign text,
  owner_id     uuid,
  archived_at  timestamptz,
  CONSTRAINT campaigns_pkey PRIMARY KEY (id),
  CONSTRAINT campaigns_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT campaigns_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT campaigns_channel_check CHECK (
    channel IN ('meta_ads', 'google_ads', 'email', 'whatsapp', 'influencer', 'referral', 'event', 'organic', 'qr', 'other')
  ),
  CONSTRAINT campaigns_status_check CHECK (status IN ('draft', 'active', 'paused', 'finished')),
  CONSTRAINT campaigns_budget_check CHECK (budget >= 0),
  CONSTRAINT campaigns_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT campaigns_dates_check CHECK (starts_on IS NULL OR ends_on IS NULL OR ends_on >= starts_on),
  CONSTRAINT campaigns_owner_fk FOREIGN KEY (workspace_id, owner_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (owner_id)
);
CREATE INDEX idx_campaigns_owner ON crm.campaigns (workspace_id, owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX idx_campaigns_active ON crm.campaigns (workspace_id, status, starts_on) WHERE archived_at IS NULL;
CREATE INDEX idx_campaigns_utm ON crm.campaigns (workspace_id, utm_campaign) WHERE utm_campaign IS NOT NULL;
COMMENT ON TABLE crm.campaigns IS 'PRD: §11 Campaign, MK-01, MK-02, MK-06, MK-07. Marketing campaigns by channel with budget (>= 0), dates (ends_on >= starts_on) and UTM tags; archived instead of deleted.';

-- ---------------------------------------------------------------------------
-- Campaign costs (one row per campaign, day and source)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.campaign_costs (
  LIKE crm._base INCLUDING DEFAULTS,
  campaign_id           uuid           NOT NULL,
  cost_date             date           NOT NULL,
  amount                numeric(18, 2) NOT NULL,
  currency              char(3)        NOT NULL DEFAULT 'COP',
  impressions           bigint,
  clicks                bigint,
  source_integration_id uuid,
  CONSTRAINT campaign_costs_pkey PRIMARY KEY (id),
  CONSTRAINT campaign_costs_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT campaign_costs_amount_check CHECK (amount >= 0),
  CONSTRAINT campaign_costs_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT campaign_costs_impressions_check CHECK (impressions IS NULL OR impressions >= 0),
  CONSTRAINT campaign_costs_clicks_check CHECK (clicks IS NULL OR clicks >= 0),
  CONSTRAINT campaign_costs_clicks_impressions_check CHECK (clicks IS NULL OR impressions IS NULL OR clicks <= impressions),
  CONSTRAINT campaign_costs_campaign_fk FOREIGN KEY (workspace_id, campaign_id)
    REFERENCES crm.campaigns (workspace_id, id) ON DELETE CASCADE,
  -- RESTRICT (not SET NULL): clearing the source could collide with the uniqueness below
  CONSTRAINT campaign_costs_source_fk FOREIGN KEY (workspace_id, source_integration_id)
    REFERENCES crm.integrations (workspace_id, id) ON DELETE RESTRICT
);
-- MK-03/MK-04: one cost row per campaign, day and source; a manual cost (NULL source) counts as one source.
CREATE UNIQUE INDEX uq_campaign_costs_day ON crm.campaign_costs (
  workspace_id, campaign_id, cost_date, coalesce(source_integration_id, '00000000-0000-0000-0000-000000000000'::uuid)
);
CREATE INDEX idx_campaign_costs_source ON crm.campaign_costs (workspace_id, source_integration_id) WHERE source_integration_id IS NOT NULL;
CREATE INDEX idx_campaign_costs_date ON crm.campaign_costs (workspace_id, cost_date);
COMMENT ON TABLE crm.campaign_costs IS 'PRD: MK-03, MK-04, MK-11 to MK-13. Daily campaign spend (amount, impressions, clicks) from an ad integration or entered by hand; unique per (campaign, day, source) with a NULL source counted as one value.';

-- ---------------------------------------------------------------------------
-- Attributions (which campaign brought a lead or deal)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.attributions (
  LIKE crm._base INCLUDING DEFAULTS,
  campaign_id   uuid          NOT NULL,
  lead_id       uuid,
  deal_id       uuid,
  model         text          NOT NULL DEFAULT 'last_touch',
  weight        numeric(5, 2) NOT NULL DEFAULT 100,
  attributed_at timestamptz   NOT NULL DEFAULT now(),
  utm           jsonb         NOT NULL DEFAULT '{}',
  CONSTRAINT attributions_pkey PRIMARY KEY (id),
  CONSTRAINT attributions_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT attributions_model_check CHECK (model IN ('first_touch', 'last_touch', 'linear')),
  CONSTRAINT attributions_weight_check CHECK (weight >= 0 AND weight <= 100),
  -- MK-14: an attribution points at a lead, a deal or both
  CONSTRAINT attributions_subject_check CHECK (lead_id IS NOT NULL OR deal_id IS NOT NULL),
  CONSTRAINT attributions_campaign_fk FOREIGN KEY (workspace_id, campaign_id)
    REFERENCES crm.campaigns (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT attributions_lead_fk FOREIGN KEY (workspace_id, lead_id)
    REFERENCES crm.leads (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT attributions_deal_fk FOREIGN KEY (workspace_id, deal_id)
    REFERENCES crm.deals (workspace_id, id) ON DELETE RESTRICT
);
-- the same campaign is credited once per subject and model
CREATE UNIQUE INDEX uq_attributions_subject ON crm.attributions (
  workspace_id, campaign_id, model,
  coalesce(lead_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(deal_id, '00000000-0000-0000-0000-000000000000'::uuid)
);
CREATE INDEX idx_attributions_lead ON crm.attributions (workspace_id, lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX idx_attributions_deal ON crm.attributions (workspace_id, deal_id) WHERE deal_id IS NOT NULL;
COMMENT ON TABLE crm.attributions IS 'PRD: §11 Attribution, MK-14. Credit of a campaign for a lead or deal under a model (first_touch, last_touch, linear) with a 0-100 weight; needs a lead or a deal; unique per campaign, subject and model.';

-- ---------------------------------------------------------------------------
-- Referrals
-- ---------------------------------------------------------------------------
CREATE TABLE crm.referrals (
  LIKE crm._base INCLUDING DEFAULTS,
  referrer_person_id  uuid,
  referrer_company_id uuid,
  referred_lead_id    uuid           NOT NULL,
  status              text           NOT NULL DEFAULT 'pending',
  reward_amount       numeric(18, 2) NOT NULL DEFAULT 0,
  currency            char(3)        NOT NULL DEFAULT 'COP',
  code                text           NOT NULL,
  CONSTRAINT referrals_pkey PRIMARY KEY (id),
  CONSTRAINT referrals_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT referrals_ws_code_key UNIQUE (workspace_id, code),
  CONSTRAINT referrals_code_check CHECK (btrim(code) <> ''),
  CONSTRAINT referrals_status_check CHECK (status IN ('pending', 'qualified', 'converted', 'rewarded', 'rejected')),
  CONSTRAINT referrals_reward_check CHECK (reward_amount >= 0),
  CONSTRAINT referrals_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT referrals_person_fk FOREIGN KEY (workspace_id, referrer_person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE SET NULL (referrer_person_id),
  CONSTRAINT referrals_company_fk FOREIGN KEY (workspace_id, referrer_company_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE SET NULL (referrer_company_id),
  CONSTRAINT referrals_lead_fk FOREIGN KEY (workspace_id, referred_lead_id)
    REFERENCES crm.leads (workspace_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_referrals_person ON crm.referrals (workspace_id, referrer_person_id) WHERE referrer_person_id IS NOT NULL;
CREATE INDEX idx_referrals_company ON crm.referrals (workspace_id, referrer_company_id) WHERE referrer_company_id IS NOT NULL;
CREATE INDEX idx_referrals_lead ON crm.referrals (workspace_id, referred_lead_id);
COMMENT ON TABLE crm.referrals IS 'PRD: §11 Referral, MK-08. A person or company that referred a lead, with status (pending to rewarded) and reward; the referral code is unique per workspace.';

-- ---------------------------------------------------------------------------
-- QR codes
-- ---------------------------------------------------------------------------
CREATE TABLE crm.qr_codes (
  LIKE crm._base INCLUDING DEFAULTS,
  campaign_id uuid,
  user_id     uuid    NOT NULL,
  code        text    NOT NULL,
  target_url  text    NOT NULL,
  scans       bigint  NOT NULL DEFAULT 0,
  active      boolean NOT NULL DEFAULT true,
  CONSTRAINT qr_codes_pkey PRIMARY KEY (id),
  CONSTRAINT qr_codes_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT qr_codes_ws_code_key UNIQUE (workspace_id, code),
  CONSTRAINT qr_codes_code_check CHECK (btrim(code) <> ''),
  CONSTRAINT qr_codes_target_url_check CHECK (target_url ~ '^https?://'),
  CONSTRAINT qr_codes_scans_check CHECK (scans >= 0),
  CONSTRAINT qr_codes_campaign_fk FOREIGN KEY (workspace_id, campaign_id)
    REFERENCES crm.campaigns (workspace_id, id) ON DELETE SET NULL (campaign_id),
  CONSTRAINT qr_codes_user_fk FOREIGN KEY (workspace_id, user_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE RESTRICT
);
CREATE INDEX idx_qr_codes_campaign ON crm.qr_codes (workspace_id, campaign_id) WHERE campaign_id IS NOT NULL;
CREATE INDEX idx_qr_codes_user ON crm.qr_codes (workspace_id, user_id);
COMMENT ON TABLE crm.qr_codes IS 'PRD: MK-09. Trackable QR codes owned by a workspace member (and optionally a campaign); the code is unique per workspace; scans never negative.';

-- ---------------------------------------------------------------------------
-- Lead capture forms
-- ---------------------------------------------------------------------------
CREATE TABLE crm.lead_forms (
  LIKE crm._base INCLUDING DEFAULTS,
  name            text    NOT NULL,
  slug            text    NOT NULL,
  campaign_id     uuid,
  fields          jsonb   NOT NULL DEFAULT '[]',
  success_message text,
  active          boolean NOT NULL DEFAULT true,
  submissions     integer NOT NULL DEFAULT 0,
  CONSTRAINT lead_forms_pkey PRIMARY KEY (id),
  CONSTRAINT lead_forms_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT lead_forms_ws_slug_key UNIQUE (workspace_id, slug),
  CONSTRAINT lead_forms_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT lead_forms_slug_check CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  CONSTRAINT lead_forms_fields_check CHECK (jsonb_typeof(fields) = 'array'),
  CONSTRAINT lead_forms_submissions_check CHECK (submissions >= 0),
  CONSTRAINT lead_forms_campaign_fk FOREIGN KEY (workspace_id, campaign_id)
    REFERENCES crm.campaigns (workspace_id, id) ON DELETE SET NULL (campaign_id)
);
CREATE INDEX idx_lead_forms_campaign ON crm.lead_forms (workspace_id, campaign_id) WHERE campaign_id IS NOT NULL;
COMMENT ON TABLE crm.lead_forms IS 'PRD: MK-05. Public lead capture forms (fields as a JSON array) optionally tied to a campaign; the slug is unique per workspace.';
