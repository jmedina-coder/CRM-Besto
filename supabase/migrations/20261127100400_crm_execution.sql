-- NDcrm+ data model, part 6: execution and personalization (tasks, activities,
-- notes, meetings, attendees, notifications) and the dynamic data engine
-- (custom fields, typed field values, saved views).
--
-- Domain file: tables, constraints, indexes, comments and domain functions only.
-- RLS, grants, touch/audit triggers and FKs to crm.workspaces are applied by the
-- hardening migration. Every reference stays inside one tenant (composite FKs);
-- user references go through crm.memberships (C9).

-- ---------------------------------------------------------------------------
-- Tasks
-- ---------------------------------------------------------------------------
CREATE TABLE crm.tasks (
  LIKE crm._base INCLUDING DEFAULTS,
  title        text        NOT NULL,
  description  text,
  status       text        NOT NULL DEFAULT 'todo',
  priority     text        NOT NULL DEFAULT 'normal',
  due_at       timestamptz,
  completed_at timestamptz,
  assignee_id  uuid,
  company_id   uuid,
  person_id    uuid,
  lead_id      uuid,
  deal_id      uuid,
  archived_at  timestamptz,
  CONSTRAINT tasks_pkey PRIMARY KEY (id),
  CONSTRAINT tasks_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT tasks_title_check CHECK (btrim(title) <> ''),
  CONSTRAINT tasks_status_check CHECK (status IN ('todo', 'in_progress', 'done', 'cancelled')),
  CONSTRAINT tasks_priority_check CHECK (priority IN ('low', 'normal', 'high')),
  CONSTRAINT tasks_done_check CHECK (status <> 'done' OR completed_at IS NOT NULL),
  CONSTRAINT tasks_assignee_fk FOREIGN KEY (workspace_id, assignee_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (assignee_id),
  CONSTRAINT tasks_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE SET NULL (company_id),
  CONSTRAINT tasks_person_fk FOREIGN KEY (workspace_id, person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE SET NULL (person_id),
  CONSTRAINT tasks_lead_fk FOREIGN KEY (workspace_id, lead_id)
    REFERENCES crm.leads (workspace_id, id) ON DELETE SET NULL (lead_id),
  CONSTRAINT tasks_deal_fk FOREIGN KEY (workspace_id, deal_id)
    REFERENCES crm.deals (workspace_id, id) ON DELETE SET NULL (deal_id)
);
CREATE INDEX idx_tasks_assignee ON crm.tasks (workspace_id, assignee_id, due_at) WHERE assignee_id IS NOT NULL;
CREATE INDEX idx_tasks_company ON crm.tasks (workspace_id, company_id) WHERE company_id IS NOT NULL;
CREATE INDEX idx_tasks_person ON crm.tasks (workspace_id, person_id) WHERE person_id IS NOT NULL;
CREATE INDEX idx_tasks_lead ON crm.tasks (workspace_id, lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX idx_tasks_deal ON crm.tasks (workspace_id, deal_id) WHERE deal_id IS NOT NULL;
CREATE INDEX idx_tasks_open ON crm.tasks (workspace_id, due_at) WHERE status IN ('todo', 'in_progress') AND archived_at IS NULL;
COMMENT ON TABLE crm.tasks IS 'PRD: §11 Task, §7 agenda.manage, CM-04. Follow-up tasks assigned to a member and optionally linked to a company, person, lead or deal; done requires completed_at.';

-- ---------------------------------------------------------------------------
-- Activities (timeline) and notes
-- ---------------------------------------------------------------------------
CREATE TABLE crm.activities (
  LIKE crm._base INCLUDING DEFAULTS,
  kind         text        NOT NULL,
  direction    text,
  subject      text,
  body         text,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  actor_id     uuid,
  company_id   uuid,
  person_id    uuid,
  lead_id      uuid,
  deal_id      uuid,
  external_ref text,
  metadata     jsonb       NOT NULL DEFAULT '{}',
  CONSTRAINT activities_pkey PRIMARY KEY (id),
  CONSTRAINT activities_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT activities_kind_check CHECK (
    kind IN ('call', 'email', 'whatsapp', 'sms', 'meeting', 'note', 'stage_change', 'system')
  ),
  CONSTRAINT activities_direction_check CHECK (direction IS NULL OR direction IN ('inbound', 'outbound')),
  -- every activity hangs from at least one subject of the timeline
  CONSTRAINT activities_link_check CHECK (num_nonnulls(company_id, person_id, lead_id, deal_id) >= 1),
  CONSTRAINT activities_actor_fk FOREIGN KEY (workspace_id, actor_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (actor_id),
  -- the timeline is history: its subjects are archived, never deleted (RESTRICT keeps the link check true)
  CONSTRAINT activities_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT activities_person_fk FOREIGN KEY (workspace_id, person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT activities_lead_fk FOREIGN KEY (workspace_id, lead_id)
    REFERENCES crm.leads (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT activities_deal_fk FOREIGN KEY (workspace_id, deal_id)
    REFERENCES crm.deals (workspace_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_activities_actor ON crm.activities (workspace_id, actor_id) WHERE actor_id IS NOT NULL;
CREATE INDEX idx_activities_company ON crm.activities (workspace_id, company_id, occurred_at DESC) WHERE company_id IS NOT NULL;
CREATE INDEX idx_activities_person ON crm.activities (workspace_id, person_id, occurred_at DESC) WHERE person_id IS NOT NULL;
CREATE INDEX idx_activities_lead ON crm.activities (workspace_id, lead_id, occurred_at DESC) WHERE lead_id IS NOT NULL;
CREATE INDEX idx_activities_deal ON crm.activities (workspace_id, deal_id, occurred_at DESC) WHERE deal_id IS NOT NULL;
CREATE INDEX idx_activities_external_ref ON crm.activities (workspace_id, external_ref) WHERE external_ref IS NOT NULL;
COMMENT ON TABLE crm.activities IS 'PRD: §11 Activity, PE-07, CM-06. Interaction timeline (calls, messages, meetings, stage changes); requires at least one of company/person/lead/deal.';

CREATE TABLE crm.notes (
  LIKE crm._base INCLUDING DEFAULTS,
  body        text    NOT NULL,
  pinned      boolean NOT NULL DEFAULT false,
  author_id   uuid,
  company_id  uuid,
  person_id   uuid,
  lead_id     uuid,
  deal_id     uuid,
  archived_at timestamptz,
  CONSTRAINT notes_pkey PRIMARY KEY (id),
  CONSTRAINT notes_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT notes_body_check CHECK (btrim(body) <> ''),
  CONSTRAINT notes_link_check CHECK (num_nonnulls(company_id, person_id, lead_id, deal_id) >= 1),
  CONSTRAINT notes_author_fk FOREIGN KEY (workspace_id, author_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (author_id),
  CONSTRAINT notes_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT notes_person_fk FOREIGN KEY (workspace_id, person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT notes_lead_fk FOREIGN KEY (workspace_id, lead_id)
    REFERENCES crm.leads (workspace_id, id) ON DELETE RESTRICT,
  CONSTRAINT notes_deal_fk FOREIGN KEY (workspace_id, deal_id)
    REFERENCES crm.deals (workspace_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_notes_author ON crm.notes (workspace_id, author_id) WHERE author_id IS NOT NULL;
CREATE INDEX idx_notes_company ON crm.notes (workspace_id, company_id) WHERE company_id IS NOT NULL;
CREATE INDEX idx_notes_person ON crm.notes (workspace_id, person_id) WHERE person_id IS NOT NULL;
CREATE INDEX idx_notes_lead ON crm.notes (workspace_id, lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX idx_notes_deal ON crm.notes (workspace_id, deal_id) WHERE deal_id IS NOT NULL;
COMMENT ON TABLE crm.notes IS 'PRD: PE-07, CM-06. Internal notes on a company, person, lead or deal (at least one); archived instead of deleted.';

-- ---------------------------------------------------------------------------
-- Meetings and attendees
-- ---------------------------------------------------------------------------
CREATE TABLE crm.meetings (
  LIKE crm._base INCLUDING DEFAULTS,
  title        text        NOT NULL,
  kind         text        NOT NULL DEFAULT 'other',
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  location     text,
  online_url   text,
  organizer_id uuid,
  company_id   uuid,
  person_id    uuid,
  lead_id      uuid,
  deal_id      uuid,
  status       text        NOT NULL DEFAULT 'scheduled',
  outcome      text,
  summary      text,
  archived_at  timestamptz,
  CONSTRAINT meetings_pkey PRIMARY KEY (id),
  CONSTRAINT meetings_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT meetings_title_check CHECK (btrim(title) <> ''),
  CONSTRAINT meetings_kind_check CHECK (kind IN ('demo', 'visit', 'call', 'other')),
  CONSTRAINT meetings_period_check CHECK (ends_at > starts_at),
  CONSTRAINT meetings_online_url_check CHECK (online_url IS NULL OR online_url ~ '^https?://'),
  CONSTRAINT meetings_status_check CHECK (status IN ('scheduled', 'done', 'cancelled', 'no_show')),
  CONSTRAINT meetings_organizer_fk FOREIGN KEY (workspace_id, organizer_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE SET NULL (organizer_id),
  CONSTRAINT meetings_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES crm.companies (workspace_id, id) ON DELETE SET NULL (company_id),
  CONSTRAINT meetings_person_fk FOREIGN KEY (workspace_id, person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE SET NULL (person_id),
  CONSTRAINT meetings_lead_fk FOREIGN KEY (workspace_id, lead_id)
    REFERENCES crm.leads (workspace_id, id) ON DELETE SET NULL (lead_id),
  CONSTRAINT meetings_deal_fk FOREIGN KEY (workspace_id, deal_id)
    REFERENCES crm.deals (workspace_id, id) ON DELETE SET NULL (deal_id)
);
CREATE INDEX idx_meetings_organizer ON crm.meetings (workspace_id, organizer_id, starts_at) WHERE organizer_id IS NOT NULL;
CREATE INDEX idx_meetings_company ON crm.meetings (workspace_id, company_id) WHERE company_id IS NOT NULL;
CREATE INDEX idx_meetings_person ON crm.meetings (workspace_id, person_id) WHERE person_id IS NOT NULL;
CREATE INDEX idx_meetings_lead ON crm.meetings (workspace_id, lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX idx_meetings_deal ON crm.meetings (workspace_id, deal_id) WHERE deal_id IS NOT NULL;
CREATE INDEX idx_meetings_upcoming ON crm.meetings (workspace_id, starts_at) WHERE status = 'scheduled' AND archived_at IS NULL;
COMMENT ON TABLE crm.meetings IS 'PRD: §11 Meeting, CM-04, CM-05, §7 agenda.manage. Demos, visits and calls with outcome and summary; ends_at must be after starts_at.';

CREATE TABLE crm.meeting_attendees (
  LIKE crm._base INCLUDING DEFAULTS,
  meeting_id uuid NOT NULL,
  user_id    uuid,
  person_id  uuid,
  email      citext,
  response   text NOT NULL DEFAULT 'pending',
  CONSTRAINT meeting_attendees_pkey PRIMARY KEY (id),
  CONSTRAINT meeting_attendees_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT meeting_attendees_response_check CHECK (response IN ('pending', 'accepted', 'declined', 'tentative')),
  CONSTRAINT meeting_attendees_email_check CHECK (email IS NULL OR email::text ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  -- an attendee is a member, a known person or at least an email address
  CONSTRAINT meeting_attendees_who_check CHECK (user_id IS NOT NULL OR person_id IS NOT NULL OR email IS NOT NULL),
  CONSTRAINT meeting_attendees_meeting_fk FOREIGN KEY (workspace_id, meeting_id)
    REFERENCES crm.meetings (workspace_id, id) ON DELETE CASCADE,
  -- members and people are archived, not deleted (RESTRICT keeps the "who" check true)
  CONSTRAINT meeting_attendees_member_fk FOREIGN KEY (workspace_id, user_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT meeting_attendees_person_fk FOREIGN KEY (workspace_id, person_id)
    REFERENCES crm.people (workspace_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_meeting_attendees_meeting ON crm.meeting_attendees (workspace_id, meeting_id);
CREATE UNIQUE INDEX uq_meeting_attendees_user ON crm.meeting_attendees (workspace_id, meeting_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX uq_meeting_attendees_person ON crm.meeting_attendees (workspace_id, meeting_id, person_id) WHERE person_id IS NOT NULL;
CREATE INDEX idx_meeting_attendees_user ON crm.meeting_attendees (workspace_id, user_id) WHERE user_id IS NOT NULL;
CREATE INDEX idx_meeting_attendees_person ON crm.meeting_attendees (workspace_id, person_id) WHERE person_id IS NOT NULL;
COMMENT ON TABLE crm.meeting_attendees IS 'PRD: CM-04, CM-05. Participants of a meeting (workspace member, person or bare email) with their response.';

-- ---------------------------------------------------------------------------
-- Notifications
-- ---------------------------------------------------------------------------
CREATE TABLE crm.notifications (
  LIKE crm._base INCLUDING DEFAULTS,
  user_id uuid  NOT NULL,
  kind    text  NOT NULL,
  title   text  NOT NULL,
  body    text,
  link    jsonb NOT NULL DEFAULT '{}',
  read_at timestamptz,
  CONSTRAINT notifications_pkey PRIMARY KEY (id),
  CONSTRAINT notifications_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT notifications_kind_check CHECK (btrim(kind) <> ''),
  CONSTRAINT notifications_title_check CHECK (btrim(title) <> ''),
  CONSTRAINT notifications_user_fk FOREIGN KEY (workspace_id, user_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE RESTRICT
);
CREATE INDEX idx_notifications_user ON crm.notifications (workspace_id, user_id, created_at DESC);
CREATE INDEX idx_notifications_unread ON crm.notifications (workspace_id, user_id, created_at DESC) WHERE read_at IS NULL;
COMMENT ON TABLE crm.notifications IS 'PRD: CM-11. In-app notifications addressed to a workspace member (read_at NULL = unread).';

-- ---------------------------------------------------------------------------
-- Dynamic data engine: custom fields, typed values, saved views (DD-01..DD-18)
-- ---------------------------------------------------------------------------
CREATE TABLE crm.custom_fields (
  LIKE crm._base INCLUDING DEFAULTS,
  entity_type text    NOT NULL,
  key         text    NOT NULL,
  label       text    NOT NULL,
  data_type   text    NOT NULL,
  options     jsonb   NOT NULL DEFAULT '[]',
  required    boolean NOT NULL DEFAULT false,
  position    integer NOT NULL DEFAULT 0,
  archived_at timestamptz,
  CONSTRAINT custom_fields_pkey PRIMARY KEY (id),
  CONSTRAINT custom_fields_ws_id_key UNIQUE (workspace_id, id),
  -- lets field_values prove that a value targets the entity type its field was defined for
  CONSTRAINT custom_fields_ws_id_entity_key UNIQUE (workspace_id, id, entity_type),
  CONSTRAINT custom_fields_ws_entity_key_key UNIQUE (workspace_id, entity_type, key),
  CONSTRAINT custom_fields_entity_type_check CHECK (
    entity_type IN ('company', 'person', 'lead', 'deal', 'product', 'task', 'customer', 'campaign')
  ),
  CONSTRAINT custom_fields_key_check CHECK (key ~ '^[a-z][a-z0-9_]*$'),
  CONSTRAINT custom_fields_label_check CHECK (btrim(label) <> ''),
  CONSTRAINT custom_fields_data_type_check CHECK (
    data_type IN (
      'text', 'number', 'currency', 'date', 'datetime', 'select', 'multiselect', 'status', 'boolean',
      'user', 'url', 'email', 'phone', 'location', 'file', 'relation', 'formula', 'score'
    )
  ),
  CONSTRAINT custom_fields_options_check CHECK (jsonb_typeof(options) IN ('array', 'object'))
);
CREATE INDEX idx_custom_fields_active ON crm.custom_fields (workspace_id, entity_type, position) WHERE archived_at IS NULL;
COMMENT ON TABLE crm.custom_fields IS 'PRD: §11 CustomField, DD-01, DD-18, CO-09. Workspace-defined attributes (18 data types) per entity type; archived attributes keep their values.';

CREATE TABLE crm.field_values (
  LIKE crm._base INCLUDING DEFAULTS,
  field_id       uuid        NOT NULL,
  entity_type    text        NOT NULL,
  entity_id      uuid        NOT NULL,
  value_text     text,
  value_number   numeric,
  value_currency char(3),
  value_bool     boolean,
  value_date     date,
  value_ts       timestamptz,
  value_json     jsonb,
  CONSTRAINT field_values_pkey PRIMARY KEY (id),
  CONSTRAINT field_values_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT field_values_unique UNIQUE (workspace_id, field_id, entity_id),
  CONSTRAINT field_values_one_value_check CHECK (
    num_nonnulls(value_text, value_number, value_bool, value_date, value_ts, value_json) <= 1
  ),
  CONSTRAINT field_values_currency_check CHECK (
    value_currency IS NULL OR (value_currency ~ '^[A-Z]{3}$' AND value_number IS NOT NULL)
  ),
  -- the entity type must be the one the field was defined for; values survive archiving the field
  CONSTRAINT field_values_field_fk FOREIGN KEY (workspace_id, field_id, entity_type)
    REFERENCES crm.custom_fields (workspace_id, id, entity_type) ON DELETE RESTRICT
);
CREATE INDEX idx_field_values_field ON crm.field_values (workspace_id, field_id, entity_type);
CREATE INDEX idx_field_values_entity ON crm.field_values (workspace_id, entity_type, entity_id);
CREATE INDEX idx_field_values_number ON crm.field_values (workspace_id, field_id, value_number) WHERE value_number IS NOT NULL;
CREATE INDEX idx_field_values_date ON crm.field_values (workspace_id, field_id, value_date) WHERE value_date IS NOT NULL;
COMMENT ON TABLE crm.field_values IS 'PRD: §11 FieldValue, DD-01 to DD-03. Typed value of a custom field for one entity (polymorphic entity_id); at most one value column set; unique per field and entity.';

CREATE TABLE crm.saved_views (
  LIKE crm._base INCLUDING DEFAULTS,
  entity_type     text    NOT NULL,
  name            text    NOT NULL,
  owner_id        uuid    NOT NULL,
  visibility      text    NOT NULL DEFAULT 'private',
  shared_role_ids uuid[]  NOT NULL DEFAULT '{}',
  config          jsonb   NOT NULL DEFAULT '{}',
  is_default      boolean NOT NULL DEFAULT false,
  archived_at     timestamptz,
  CONSTRAINT saved_views_pkey PRIMARY KEY (id),
  CONSTRAINT saved_views_ws_id_key UNIQUE (workspace_id, id),
  CONSTRAINT saved_views_entity_type_check CHECK (entity_type ~ '^[a-z][a-z_]*$'),
  CONSTRAINT saved_views_name_check CHECK (btrim(name) <> ''),
  CONSTRAINT saved_views_visibility_check CHECK (visibility IN ('private', 'shared')),
  -- private views are not shared with any role; a shared view with no roles is visible to the whole workspace
  CONSTRAINT saved_views_shared_roles_check CHECK (visibility = 'shared' OR cardinality(shared_role_ids) = 0),
  CONSTRAINT saved_views_owner_fk FOREIGN KEY (workspace_id, owner_id)
    REFERENCES crm.memberships (workspace_id, user_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX uq_saved_views_name ON crm.saved_views (workspace_id, entity_type, owner_id, lower(name)) WHERE archived_at IS NULL;
CREATE UNIQUE INDEX uq_saved_views_default ON crm.saved_views (workspace_id, entity_type, owner_id) WHERE is_default AND archived_at IS NULL;
CREATE INDEX idx_saved_views_owner ON crm.saved_views (workspace_id, owner_id);
CREATE INDEX idx_saved_views_shared ON crm.saved_views (workspace_id, entity_type) WHERE visibility = 'shared' AND archived_at IS NULL;
COMMENT ON TABLE crm.saved_views IS 'PRD: §11 SavedView, DD-08, DD-09. Saved filters/columns per entity; private to the owner or shared with the workspace (or with the listed roles).';

-- shared_role_ids is an array (no FK possible): every id must be a role of the same workspace.
CREATE OR REPLACE FUNCTION crm.check_saved_view_roles() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF cardinality(NEW.shared_role_ids) > 0 AND EXISTS (
    SELECT 1
      FROM unnest(NEW.shared_role_ids) AS s (role_id)
     WHERE NOT EXISTS (
       SELECT 1 FROM crm.roles r WHERE r.workspace_id = NEW.workspace_id AND r.id = s.role_id
     )
  ) THEN
    RAISE EXCEPTION 'shared_role_ids must reference roles of the same workspace'
      USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER saved_views_roles BEFORE INSERT OR UPDATE OF shared_role_ids, workspace_id ON crm.saved_views
  FOR EACH ROW EXECUTE FUNCTION crm.check_saved_view_roles();
COMMENT ON FUNCTION crm.check_saved_view_roles() IS 'Trigger: every uuid in saved_views.shared_role_ids must be a role of the view''s workspace.';
