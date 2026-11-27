-- NDcrm+ data model, part 7: communication (conversations, messages, templates,
-- contact frequency limits).
--
-- Domain file: tables, constraints, indexes and comments only. RLS, grants,
-- touch/audit triggers and FKs to crm.workspaces are applied by the hardening
-- migration. Every reference stays inside one tenant (composite FKs); user
-- references go through crm.memberships (C9).

-- ---------------------------------------------------------------------------
-- Message templates (referenced by messages)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.message_templates (
  LIKE crm._base INCLUDING DEFAULTS,
  channel              text   NOT NULL,
  name                 text   NOT NULL,
  subject              text,
  body                 text   NOT NULL,
  variables            text[] NOT NULL DEFAULT '{}',
  status               text   NOT NULL DEFAULT 'draft',
  external_template_id text,
  archived_at          timestamptz,
  CONSTRAINT message_templates_pkey PRIMARY KEY (id),
  CONSTRAINT message_templates_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT message_templates_channel_check CHECK (channel IN ('whatsapp', 'email', 'sms')),
  CONSTRAINT message_templates_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT message_templates_body_check CHECK (btrim(body) <> ''),
  CONSTRAINT message_templates_status_check CHECK (status IN ('draft', 'approved', 'archived')),
  CONSTRAINT message_templates_external_check CHECK (external_template_id IS NULL OR btrim(external_template_id) <> '')
);
CREATE UNIQUE INDEX uq_message_templates_name ON crm.message_templates (workspace_id, channel, lower(name)) WHERE archived_at IS NULL;
CREATE INDEX idx_message_templates_approved ON crm.message_templates (workspace_id, channel) WHERE status = 'approved' AND archived_at IS NULL;
COMMENT ON TABLE crm.message_templates IS 'PRD: CM-07. Reusable message templates per channel with variables; only approved templates are meant to be sent; external_template_id links the provider-approved template (e.g. WhatsApp).';

-- ---------------------------------------------------------------------------
-- Conversations
-- ---------------------------------------------------------------------------
CREATE TABLE crm.conversations (
  LIKE crm._base INCLUDING DEFAULTS,
  channel            text        NOT NULL,
  integration_id     uuid,
  person_id          uuid,
  company_id         uuid,
  lead_id            uuid,
  deal_id            uuid,
  assignee_id        uuid,
  status             text        NOT NULL DEFAULT 'open',
  subject            text,
  last_message_at    timestamptz,
  external_thread_id text,
  archived_at        timestamptz,
  CONSTRAINT conversations_pkey PRIMARY KEY (id),
  CONSTRAINT conversations_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT conversations_channel_check CHECK (channel IN ('whatsapp', 'email', 'sms', 'call', 'internal')),
  CONSTRAINT conversations_status_check CHECK (status IN ('open', 'pending', 'closed', 'snoozed')),
  CONSTRAINT conversations_thread_check CHECK (external_thread_id IS NULL OR btrim(external_thread_id) <> ''),
  CONSTRAINT conversations_integration_fk FOREIGN KEY (workspace_id, integration_id)
    REFERENCES crm.integrations (workspace_id, id) ON DELETE SET NULL (integration_id),
  CONSTRAINT conversations_person_fk FOREIGN KEY (workspace_id, person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE SET NULL (person_id),
  CONSTRAINT conversations_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE SET NULL (company_id),
  CONSTRAINT conversations_lead_fk FOREIGN KEY (workspace_id, lead_id)
    REFERENCES crm.leads (workspace_id, id) ON DELETE SET NULL (lead_id),
  CONSTRAINT conversations_deal_fk FOREIGN KEY (workspace_id, deal_id)
    REFERENCES crm.deals (workspace_id, id) ON DELETE SET NULL (deal_id),
  CONSTRAINT conversations_assignee_fk FOREIGN KEY (workspace_id, assignee_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (assignee_id)
);
-- a provider thread maps to exactly one conversation (idempotent inbound sync); also backs the integration FK index
CREATE UNIQUE INDEX uq_conversations_thread ON crm.conversations (workspace_id, integration_id, external_thread_id)
  WHERE integration_id IS NOT NULL AND external_thread_id IS NOT NULL;
CREATE INDEX idx_conversations_integration ON crm.conversations (workspace_id, integration_id) WHERE integration_id IS NOT NULL;
CREATE INDEX idx_conversations_person ON crm.conversations (workspace_id, person_id) WHERE person_id IS NOT NULL;
CREATE INDEX idx_conversations_company ON crm.conversations (workspace_id, company_id) WHERE company_id IS NOT NULL;
CREATE INDEX idx_conversations_lead ON crm.conversations (workspace_id, lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX idx_conversations_deal ON crm.conversations (workspace_id, deal_id) WHERE deal_id IS NOT NULL;
CREATE INDEX idx_conversations_assignee ON crm.conversations (workspace_id, assignee_id, last_message_at DESC) WHERE assignee_id IS NOT NULL;
CREATE INDEX idx_conversations_inbox ON crm.conversations (workspace_id, status, last_message_at DESC) WHERE archived_at IS NULL;
COMMENT ON TABLE crm.conversations IS 'PRD: §11 Conversation, CM-01, CM-09, CM-10. Unified inbox thread per channel linked to person/company/lead/deal; unique per (integration, external_thread_id) when both are set.';

-- ---------------------------------------------------------------------------
-- Messages (event table: no revision/created_by; status moves queued -> read)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.messages (
  id              uuid        NOT NULL DEFAULT gen_random_uuid(),
  workspace_id    uuid        NOT NULL DEFAULT crm.current_workspace_id(),
  conversation_id uuid        NOT NULL,
  direction       text        NOT NULL,
  sender_user_id  uuid,
  body            text,
  status          text        NOT NULL DEFAULT 'queued',
  external_id     text,
  sent_at         timestamptz,
  delivered_at    timestamptz,
  read_at         timestamptz,
  attachments     jsonb       NOT NULL DEFAULT '[]',
  template_id     uuid,
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT messages_pkey PRIMARY KEY (id),
  CONSTRAINT messages_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT messages_direction_check CHECK (direction IN ('inbound', 'outbound')),
  CONSTRAINT messages_status_check CHECK (status IN ('queued', 'sent', 'delivered', 'read', 'failed')),
  CONSTRAINT messages_attachments_check CHECK (jsonb_typeof(attachments) = 'array'),
  -- a message carries text or at least one attachment
  CONSTRAINT messages_content_check CHECK (btrim(coalesce(body, '')) <> '' OR jsonb_array_length(attachments) > 0),
  CONSTRAINT messages_external_id_check CHECK (external_id IS NULL OR btrim(external_id) <> ''),
  -- only outbound messages are written by a workspace member
  CONSTRAINT messages_sender_check CHECK (direction = 'outbound' OR sender_user_id IS NULL),
  CONSTRAINT messages_delivered_order_check CHECK (delivered_at IS NULL OR sent_at IS NULL OR delivered_at >= sent_at),
  CONSTRAINT messages_read_order_check CHECK (read_at IS NULL OR sent_at IS NULL OR read_at >= sent_at),
  CONSTRAINT messages_conversation_fk FOREIGN KEY (workspace_id, conversation_id)
    REFERENCES crm.conversations (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT messages_sender_fk FOREIGN KEY (workspace_id, sender_user_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (sender_user_id),
  CONSTRAINT messages_template_fk FOREIGN KEY (workspace_id, template_id)
    REFERENCES crm.message_templates (workspace_id, id) ON DELETE SET NULL (template_id)
);
CREATE INDEX idx_messages_conversation ON crm.messages (workspace_id, conversation_id, created_at);
-- provider message ids are idempotent inside a conversation (webhook redelivery)
CREATE UNIQUE INDEX uq_messages_external ON crm.messages (workspace_id, conversation_id, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX idx_messages_sender ON crm.messages (workspace_id, sender_user_id) WHERE sender_user_id IS NOT NULL;
CREATE INDEX idx_messages_template ON crm.messages (workspace_id, template_id) WHERE template_id IS NOT NULL;
CREATE INDEX idx_messages_pending ON crm.messages (workspace_id, created_at) WHERE status = 'queued';
COMMENT ON TABLE crm.messages IS 'PRD: §11 Message, CM-02, CM-03. Inbound/outbound messages of a conversation with delivery state and attachments; unique per (conversation, external_id) when set.';

-- ---------------------------------------------------------------------------
-- Frequency limits (contact fatigue control)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.frequency_limits (
  LIKE crm._base INCLUDING DEFAULTS,
  channel          text    NOT NULL,
  scope            text    NOT NULL,
  max_messages     integer NOT NULL,
  per_period_hours integer NOT NULL,
  active           boolean NOT NULL DEFAULT true,
  CONSTRAINT frequency_limits_pkey PRIMARY KEY (id),
  CONSTRAINT frequency_limits_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT frequency_limits_channel_check CHECK (channel IN ('whatsapp', 'email', 'sms', 'call', 'any')),
  CONSTRAINT frequency_limits_scope_check CHECK (scope IN ('person', 'company', 'workspace')),
  CONSTRAINT frequency_limits_max_check CHECK (max_messages > 0),
  CONSTRAINT frequency_limits_period_check CHECK (per_period_hours > 0)
);
-- one active limit per channel and scope
CREATE UNIQUE INDEX uq_frequency_limits_active ON crm.frequency_limits (workspace_id, channel, scope) WHERE active;
COMMENT ON TABLE crm.frequency_limits IS 'PRD: CM-13. Maximum messages per channel and scope (person, company, workspace) within a period in hours; both numbers are positive; one active limit per channel and scope.';
