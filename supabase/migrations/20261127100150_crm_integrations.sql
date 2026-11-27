-- NDcrm+ data model, part 3: integrations (connections, webhooks, delivery
-- log and external id mappings). Secrets are never stored: secret_ref names a
-- secret in an external store.
--
-- Domain file: no RLS, grants or touch/audit triggers (applied by hardening).

CREATE TABLE crm.integrations (
  LIKE crm._base INCLUDING DEFAULTS,
  kind         text  NOT NULL,
  name         text  NOT NULL,
  status       text  NOT NULL DEFAULT 'pending',
  config       jsonb NOT NULL DEFAULT '{}',
  secret_ref   text,
  last_sync_at timestamptz,
  archived_at  timestamptz,
  CONSTRAINT integrations_pkey PRIMARY KEY (id),
  CONSTRAINT integrations_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT integrations_kind_check CHECK (
    kind IN ('besto', 'whatsapp', 'gmail', 'outlook', 'meta_ads', 'google_ads', 'openai', 'mapbox', 'custom')
  ),
  CONSTRAINT integrations_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT integrations_status_check CHECK (status IN ('pending', 'active', 'paused', 'error', 'disconnected'))
);
CREATE UNIQUE INDEX uq_integrations_name ON crm.integrations (workspace_id, kind, name) WHERE archived_at IS NULL;
CREATE INDEX idx_integrations_active ON crm.integrations (workspace_id, kind) WHERE archived_at IS NULL;
COMMENT ON TABLE crm.integrations IS 'PRD: §11 Integration, §12. External systems connected to a workspace; credentials only by secret_ref.';

CREATE TABLE crm.webhooks (
  LIKE crm._base INCLUDING DEFAULTS,
  integration_id uuid    NOT NULL,
  direction      text    NOT NULL,
  url            text,
  events         text[]  NOT NULL DEFAULT '{}',
  secret_ref     text,
  active         boolean NOT NULL DEFAULT true,
  CONSTRAINT webhooks_pkey PRIMARY KEY (id),
  CONSTRAINT webhooks_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT webhooks_direction_check CHECK (direction IN ('inbound', 'outbound')),
  CONSTRAINT webhooks_url_check CHECK (url IS NULL OR url ~ '^https?://'),
  CONSTRAINT webhooks_outbound_url_check CHECK (direction <> 'outbound' OR url IS NOT NULL),
  CONSTRAINT webhooks_integration_fk FOREIGN KEY (workspace_id, integration_id)
    REFERENCES crm.integrations (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_webhooks_integration ON crm.webhooks (workspace_id, integration_id);
COMMENT ON TABLE crm.webhooks IS 'PRD: §11 Webhook, §12. Inbound endpoints and outbound subscriptions of an integration.';

-- One row per received event: the unique key makes redelivery idempotent (§12).
CREATE TABLE crm.webhook_deliveries (
  LIKE crm._base INCLUDING DEFAULTS,
  integration_id  uuid        NOT NULL,
  webhook_id      uuid,
  event_id        text        NOT NULL,
  event_type      text        NOT NULL,
  payload         jsonb       NOT NULL DEFAULT '{}',
  signature_valid boolean,
  status          text        NOT NULL DEFAULT 'received',
  attempts        integer     NOT NULL DEFAULT 0,
  next_retry_at   timestamptz,
  processed_at    timestamptz,
  error           text,
  CONSTRAINT webhook_deliveries_pkey PRIMARY KEY (id),
  CONSTRAINT webhook_deliveries_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT webhook_deliveries_event_unique UNIQUE (workspace_id, integration_id, event_id),
  CONSTRAINT webhook_deliveries_event_id_check CHECK (btrim(event_id) <> ''),
  CONSTRAINT webhook_deliveries_status_check CHECK (status IN ('received', 'processed', 'failed', 'duplicate')),
  CONSTRAINT webhook_deliveries_attempts_check CHECK (attempts >= 0),
  CONSTRAINT webhook_deliveries_processed_check CHECK (status <> 'processed' OR processed_at IS NOT NULL),
  CONSTRAINT webhook_deliveries_integration_fk FOREIGN KEY (workspace_id, integration_id)
    REFERENCES crm.integrations (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT webhook_deliveries_webhook_fk FOREIGN KEY (workspace_id, webhook_id)
    REFERENCES crm.webhooks (workspace_id, id) ON DELETE SET NULL (webhook_id)
);
CREATE INDEX idx_webhook_deliveries_webhook ON crm.webhook_deliveries (workspace_id, webhook_id) WHERE webhook_id IS NOT NULL;
CREATE INDEX idx_webhook_deliveries_retry ON crm.webhook_deliveries (workspace_id, next_retry_at) WHERE status IN ('received', 'failed');
CREATE INDEX idx_webhook_deliveries_integration ON crm.webhook_deliveries (workspace_id, integration_id, created_at DESC);
COMMENT ON TABLE crm.webhook_deliveries IS 'PRD: §12. Webhook event log; unique per (integration, event_id) so redelivered events are idempotent.';

-- Maps a CRM entity to its id in an external system, one-to-one per entity type.
CREATE TABLE crm.external_mappings (
  LIKE crm._base INCLUDING DEFAULTS,
  integration_id uuid        NOT NULL,
  entity_type    text        NOT NULL,
  entity_id      uuid        NOT NULL,
  external_id    text        NOT NULL,
  last_synced_at timestamptz,
  CONSTRAINT external_mappings_pkey PRIMARY KEY (id),
  CONSTRAINT external_mappings_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT external_mappings_external_unique UNIQUE (workspace_id, integration_id, entity_type, external_id),
  CONSTRAINT external_mappings_entity_unique UNIQUE (workspace_id, integration_id, entity_type, entity_id),
  CONSTRAINT external_mappings_entity_type_check CHECK (entity_type ~ '^[a-z][a-z_]*$'),
  CONSTRAINT external_mappings_external_id_check CHECK (btrim(external_id) <> ''),
  CONSTRAINT external_mappings_integration_fk FOREIGN KEY (workspace_id, integration_id)
    REFERENCES crm.integrations (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_external_mappings_entity ON crm.external_mappings (workspace_id, entity_type, entity_id);
COMMENT ON TABLE crm.external_mappings IS 'PRD: §11 ExternalMapping, §12. External ids are unique per integration and entity type.';
