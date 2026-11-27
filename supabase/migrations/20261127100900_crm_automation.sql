-- NDcrm+ data model, part 9: automation (workflows, triggers, actions and
-- executions).
--
-- Domain file: tables, constraints, indexes and comments only. RLS, grants,
-- touch/audit triggers and FKs to crm.workspaces are applied by the hardening
-- migration. Every reference stays inside one tenant (composite FKs); user
-- references go through crm.memberships (C9). Executions point at their subject
-- polymorphically (subject_type/subject_id, no FK).

-- ---------------------------------------------------------------------------
-- Workflows
-- ---------------------------------------------------------------------------
CREATE TABLE crm.workflows (
  LIKE crm._base INCLUDING DEFAULTS,
  name        text    NOT NULL,
  description text,
  status      text    NOT NULL DEFAULT 'draft',
  version     integer NOT NULL DEFAULT 1,
  definition  jsonb   NOT NULL DEFAULT '{}',
  archived_at timestamptz,
  CONSTRAINT workflows_pkey PRIMARY KEY (id),
  CONSTRAINT workflows_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT workflows_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT workflows_status_check CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  CONSTRAINT workflows_version_check CHECK (version >= 1),
  CONSTRAINT workflows_definition_check CHECK (jsonb_typeof(definition) = 'object')
);
CREATE UNIQUE INDEX uq_workflows_name ON crm.workflows (workspace_id, lower(name)) WHERE archived_at IS NULL;
CREATE INDEX idx_workflows_active ON crm.workflows (workspace_id) WHERE status = 'active' AND archived_at IS NULL;
COMMENT ON TABLE crm.workflows IS 'PRD: §11 Workflow, AU-01, AU-09. Automation definition with status (draft, active, paused, archived) and a version >= 1 bumped on every change of the definition.';

-- ---------------------------------------------------------------------------
-- Triggers (domain events or schedules that start a workflow)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.triggers (
  LIKE crm._base INCLUDING DEFAULTS,
  workflow_id   uuid    NOT NULL,
  event_type    text,
  conditions    jsonb   NOT NULL DEFAULT '{}',
  schedule_cron text,
  active        boolean NOT NULL DEFAULT true,
  CONSTRAINT triggers_pkey PRIMARY KEY (id),
  CONSTRAINT triggers_ws_id_key UNIQUE (workspace_id, id),
  -- lets executions prove that their trigger belongs to their workflow
  CONSTRAINT triggers_ws_workflow_id_key UNIQUE (workspace_id, workflow_id, id),
  CONSTRAINT triggers_event_type_check CHECK (event_type IS NULL OR btrim(event_type) <> ''),
  -- five whitespace-separated cron fields
  CONSTRAINT triggers_cron_check CHECK (schedule_cron IS NULL OR schedule_cron ~ '^\S+(\s+\S+){4}$'),
  CONSTRAINT triggers_conditions_check CHECK (jsonb_typeof(conditions) = 'object'),
  -- a trigger reacts to an event, to a schedule, or both
  CONSTRAINT triggers_kind_check CHECK (event_type IS NOT NULL OR schedule_cron IS NOT NULL),
  CONSTRAINT triggers_workflow_fk FOREIGN KEY (workspace_id, workflow_id)
    REFERENCES crm.workflows (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_triggers_workflow ON crm.triggers (workspace_id, workflow_id);
CREATE INDEX idx_triggers_event ON crm.triggers (workspace_id, event_type) WHERE active AND event_type IS NOT NULL;
COMMENT ON TABLE crm.triggers IS 'PRD: §11 Trigger, AU-02. What starts a workflow: an event_type and/or a schedule_cron (at least one), with optional conditions.';

-- ---------------------------------------------------------------------------
-- Actions (ordered steps of a workflow)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.actions (
  LIKE crm._base INCLUDING DEFAULTS,
  workflow_id       uuid    NOT NULL,
  position          integer NOT NULL,
  kind              text    NOT NULL,
  config            jsonb   NOT NULL DEFAULT '{}',
  requires_approval boolean NOT NULL DEFAULT false,
  CONSTRAINT actions_pkey PRIMARY KEY (id),
  CONSTRAINT actions_ws_id_key UNIQUE (workspace_id, id),
  -- stable order inside a workflow; deferred so steps can be reordered in one transaction
  CONSTRAINT actions_position_key UNIQUE (workspace_id, workflow_id, position) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT actions_position_check CHECK (position >= 0),
  CONSTRAINT actions_kind_check CHECK (
    kind IN ('assign', 'create_task', 'send_message', 'update_field', 'wait', 'branch', 'webhook', 'notify')
  ),
  CONSTRAINT actions_config_check CHECK (jsonb_typeof(config) = 'object'),
  CONSTRAINT actions_workflow_fk FOREIGN KEY (workspace_id, workflow_id)
    REFERENCES crm.workflows (workspace_id, id) ON DELETE CASCADE
);
COMMENT ON TABLE crm.actions IS 'PRD: §11 Action, AU-03 to AU-07, AU-11. Ordered steps of a workflow (assign, create_task, send_message, update_field, wait, branch, webhook, notify); (workflow, position) unique and DEFERRABLE INITIALLY DEFERRED; requires_approval holds the step until a member approves.';

-- ---------------------------------------------------------------------------
-- Executions (run log, idempotent per workflow and dedupe_key)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.executions (
  LIKE crm._base INCLUDING DEFAULTS,
  workflow_id     uuid        NOT NULL,
  trigger_id      uuid,
  status          text        NOT NULL DEFAULT 'queued',
  subject_type    text,
  subject_id      uuid,
  dedupe_key      text        NOT NULL,
  attempts        integer     NOT NULL DEFAULT 0,
  max_attempts    integer     NOT NULL DEFAULT 3,
  next_attempt_at timestamptz,
  started_at      timestamptz,
  finished_at     timestamptz,
  error           text,
  steps           jsonb       NOT NULL DEFAULT '[]',
  simulated       boolean     NOT NULL DEFAULT false,
  approved_by     uuid,
  CONSTRAINT executions_pkey PRIMARY KEY (id),
  CONSTRAINT executions_ws_id_key UNIQUE (workspace_id, id),
  -- AU-12: the same event never runs the same workflow twice
  CONSTRAINT executions_dedupe_key UNIQUE (workspace_id, workflow_id, dedupe_key),
  CONSTRAINT executions_status_check CHECK (
    status IN ('queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'simulated')
  ),
  CONSTRAINT executions_subject_type_check CHECK (
    subject_type IS NULL OR subject_type IN ('company', 'person', 'lead', 'deal', 'candidate', 'customer')
  ),
  CONSTRAINT executions_subject_check CHECK ((subject_type IS NULL) = (subject_id IS NULL)),
  CONSTRAINT executions_dedupe_check CHECK (btrim(dedupe_key) <> ''),
  CONSTRAINT executions_max_attempts_check CHECK (max_attempts >= 1),
  CONSTRAINT executions_attempts_check CHECK (attempts >= 0 AND attempts <= max_attempts),
  CONSTRAINT executions_finished_order_check CHECK (finished_at IS NULL OR started_at IS NULL OR finished_at >= started_at),
  -- finished runs are stamped; a running one has started
  CONSTRAINT executions_finished_status_check CHECK (
    status NOT IN ('succeeded', 'failed', 'cancelled', 'simulated') OR finished_at IS NOT NULL
  ),
  CONSTRAINT executions_running_check CHECK (status <> 'running' OR started_at IS NOT NULL),
  CONSTRAINT executions_steps_check CHECK (jsonb_typeof(steps) = 'array'),
  -- AU-10: a simulation (dry run) never leaves its own status, and only a simulation has it
  CONSTRAINT executions_simulated_check CHECK (simulated = (status = 'simulated')),
  CONSTRAINT executions_workflow_fk FOREIGN KEY (workspace_id, workflow_id)
    REFERENCES crm.workflows (workspace_id, id) ON DELETE RESTRICT,
  -- the trigger must belong to the same workflow (checked only while trigger_id is set)
  CONSTRAINT executions_trigger_fk FOREIGN KEY (workspace_id, workflow_id, trigger_id)
    REFERENCES crm.triggers (workspace_id, workflow_id, id) ON DELETE SET NULL (trigger_id),
  CONSTRAINT executions_approved_by_fk FOREIGN KEY (workspace_id, approved_by)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (approved_by)
);
CREATE INDEX idx_executions_trigger ON crm.executions (workspace_id, workflow_id, trigger_id) WHERE trigger_id IS NOT NULL;
CREATE INDEX idx_executions_approved_by ON crm.executions (workspace_id, approved_by) WHERE approved_by IS NOT NULL;
CREATE INDEX idx_executions_subject ON crm.executions (workspace_id, subject_type, subject_id) WHERE subject_id IS NOT NULL;
CREATE INDEX idx_executions_due ON crm.executions (workspace_id, next_attempt_at) WHERE status IN ('queued', 'waiting_approval');
CREATE INDEX idx_executions_recent ON crm.executions (workspace_id, workflow_id, created_at DESC);
COMMENT ON TABLE crm.executions IS 'PRD: §11 Execution, AU-08, AU-10, AU-12. Run log of a workflow with attempts (0..max_attempts), retries and step results; unique (workflow, dedupe_key) makes runs idempotent; simulated = true only with status simulated (dry run).';
