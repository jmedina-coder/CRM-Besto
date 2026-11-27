# Modelo de datos de NDcrm+ (esquema `crm`)

Modelo relacional completo del PRD v1.0 (§11 y los requerimientos de §5–§13): **85 tablas** en 11 dominios, con aislamiento por organización, permisos como datos, auditoría y reglas de integridad aplicadas por la propia base de datos. Está en `supabase/migrations/*_crm_*.sql`.

> **Estado.** El modelo está validado (167 pruebas en PGlite y aplicación completa en PostgreSQL 17.11), pero **la aplicación desplegada todavía usa las tablas del piloto** (`besto_*`). Pasar la aplicación a este modelo corresponde a las historias US-02-xx y US-07-06 del plan; no forma parte de estas migraciones.

## Cómo aplicarlo

```bash
supabase login
supabase link --project-ref <ref-del-proyecto>
supabase db push --dry-run   # lista lo que se va a aplicar, sin ejecutar
supabase db push             # aplica las migraciones pendientes, en orden
```

- Las migraciones se aplican **por orden de fecha**; la de endurecimiento (`..109900`) y la de semillas (`..109950`) van al final a propósito. Las tablas nuevas que se agreguen después deben ir en migraciones con fecha posterior y terminar con `SELECT crm.harden_tenant_tables();`.
- Una migración ya aplicada **no se edita**: los cambios van en una migración nueva.
- Todo es aditivo: crea el esquema `crm` y no toca `public.besto_*`. El esquema `crm` no queda expuesto por la API pública de Supabase.

## Cómo se usa desde la aplicación

La aplicación se conecta como dueño de la base y, **en cada transacción**, fija el contexto y baja de privilegios:

```sql
BEGIN;
SET LOCAL ROLE crm_app;
SELECT set_config('app.workspace_id', '<uuid de la organización>', true),
       set_config('app.user_id',      '<uuid del usuario>',        true);
-- ... consultas: solo se ve y se escribe la organización del contexto ...
COMMIT;
```

Sin contexto, `crm_app` no ve ninguna fila. Autenticación, aprovisionamiento (`crm.create_workspace(...)`) y migraciones usan la conexión de dueño, que no está sujeta a RLS.

## Reglas de diseño

| Regla | Cómo se aplica |
|---|---|
| Aislamiento por organización (RNF-06) | Toda tabla de negocio tiene `workspace_id`; las referencias entre tablas son claves foráneas compuestas `(workspace_id, x_id)`, así una fila nunca apunta a otra organización. RLS con la política `tenant_isolation`. |
| Usuarios de otra organización | Toda referencia a un usuario (`owner_id`, `assignee_id`, ...) apunta a `memberships (workspace_id, user_id)`, nunca a `users`. |
| Permisos como datos (§7) | `roles`, `permissions` y `role_permissions`; `crm.seed_security_defaults()` carga la matriz del PRD. No hay nombres ni roles en el código. |
| Auditoría (RNF-07) | `audit_log` es de solo anexado (rechaza UPDATE, DELETE y TRUNCATE); lo llena un disparador `SECURITY DEFINER`, la aplicación no puede escribirlo. |
| Concurrencia (DD-17) | Las tablas editables tienen `revision`, que sube en cada UPDATE. |
| Archivar, no borrar (CO-01, RNF-13) | Las tablas con `archived_at` no permiten DELETE a `crm_app`. |
| Dinero y tiempo | `numeric(18,2)` + moneda de 3 letras (COP por defecto); fechas con `timestamptz`; correos `citext`; teléfonos E.164. |
| Búsqueda y duplicados | Columna `search` (tsvector) con índice GIN y índices de trigramas en nombres. |
| Tarifas versionadas (§8) | `price_versions` con rangos aprobados que no se solapan (restricción `EXCLUDE`). |
| Idempotencia (§12) | Entregas de webhooks únicas por (integración, evento); identificadores externos únicos por integración. |
| Descubrir no es autorizar (§5.4) | `discovery_candidates.contact_authorized` solo puede ser verdadero cuando el candidato fue importado. |

## Decisiones respecto al plan

- **SQL en lugar de Prisma.** Las claves compuestas por organización, RLS, rangos exclusivos y disparadores no se expresan en un esquema Prisma. El plan (ADR-001) asumía Prisma; esto lo reemplaza. La aplicación puede usar `postgres.js` ahora y generar un cliente tipado después.
- **Esquema `crm`, no `public`**, para que la API de datos de Supabase no lo exponga.
- **Valores personalizados tipados** en `field_values` (entidad `FieldValue` del PRD) en lugar de JSONB dentro de cada fila; resuelve la decisión D-05 del plan.

## Cómo agregar tablas

1. Crear una migración nueva con fecha posterior a todas las existentes.
2. Tablas editables: `CREATE TABLE crm.x (LIKE crm._base INCLUDING DEFAULTS, ..., PRIMARY KEY (id), UNIQUE (workspace_id, id))`; el resto de las columnas y restricciones a mano.
3. Referencias: claves foráneas compuestas a `(workspace_id, id)`; usuarios vía `memberships`.
4. `COMMENT ON TABLE ... IS 'PRD: <ids>'` y un índice por cada clave foránea.
5. Terminar la migración con `SELECT crm.harden_tenant_tables();` (RLS, permisos, auditoría). `tests/db/invariants.test.mjs` falla si una tabla queda sin proteger.

## Mapa de tablas

Las columnas «PRD» salen de los comentarios de cada tabla en la base. **Archivable** = tiene `archived_at`.

### Automatización

| Tabla | Tenant | Archivable | Columnas | PRD y propósito |
|---|---|---|---|---|
| `actions` | sí | — | 12 | §11 Action, AU-03 to AU-07, AU-11. Ordered steps of a workflow (assign, create_task, send_message, update_field, wait, branch, webhook, notify); (workflow, position) unique and DEFERRABLE IN |
| `executions` | sí | — | 22 | §11 Execution, AU-08, AU-10, AU-12. Run log of a workflow with attempts (0..max_attempts), retries and step results; unique (workflow, dedupe_key) makes runs idempotent; simulated = true onl |
| `triggers` | sí | — | 12 | §11 Trigger, AU-02. What starts a workflow: an event_type and/or a schedule_cron (at least one), with optional conditions. |
| `workflows` | sí | sí | 13 | §11 Workflow, AU-01, AU-09. Automation definition with status (draft, active, paused, archived) and a version >= 1 bumped on every change of the definition. |

Archivo: `supabase/migrations/20261127100900_crm_automation.sql`

### Actividades y personalización

| Tabla | Tenant | Archivable | Columnas | PRD y propósito |
|---|---|---|---|---|
| `activities` | sí | — | 19 | §11 Activity, PE-07, CM-06. Interaction timeline (calls, messages, meetings, stage changes); requires at least one of company/person/lead/deal. |
| `custom_fields` | sí | sí | 15 | §11 CustomField, DD-01, DD-18, CO-09. Workspace-defined attributes (18 data types) per entity type; archived attributes keep their values. |
| `field_values` | sí | — | 17 | §11 FieldValue, DD-01 to DD-03. Typed value of a custom field for one entity (polymorphic entity_id); at most one value column set; unique per field and entity. |
| `meeting_attendees` | sí | — | 12 | CM-04, CM-05. Participants of a meeting (workspace member, person or bare email) with their response. |
| `meetings` | sí | sí | 22 | §11 Meeting, CM-04, CM-05, §7 agenda.manage. Demos, visits and calls with outcome and summary; ends_at must be after starts_at. |
| `notes` | sí | sí | 15 | PE-07, CM-06. Internal notes on a company, person, lead or deal (at least one); archived instead of deleted. |
| `notifications` | sí | — | 13 | CM-11. In-app notifications addressed to a workspace member (read_at NULL = unread). |
| `saved_views` | sí | sí | 15 | §11 SavedView, DD-08, DD-09. Saved filters/columns per entity; private to the owner or shared with the workspace (or with the listed roles). |
| `tasks` | sí | sí | 19 | §11 Task, §7 agenda.manage, CM-04. Follow-up tasks assigned to a member and optionally linked to a company, person, lead or deal; done requires completed_at. |

Archivo: `supabase/migrations/20261127100400_crm_execution.sql`

### Marketing

| Tabla | Tenant | Archivable | Columnas | PRD y propósito |
|---|---|---|---|---|
| `attributions` | sí | — | 14 | §11 Attribution, MK-14. Credit of a campaign for a lead or deal under a model (first_touch, last_touch, linear) with a 0-100 weight; needs a lead or a deal; unique per campaign, subject and |
| `campaign_costs` | sí | — | 14 | MK-03, MK-04, MK-11 to MK-13. Daily campaign spend (amount, impressions, clicks) from an ad integration or entered by hand; unique per (campaign, day, source) with a NULL source counted as o |
| `campaigns` | sí | sí | 19 | §11 Campaign, MK-01, MK-02, MK-06, MK-07. Marketing campaigns by channel with budget (>= 0), dates (ends_on >= starts_on) and UTM tags; archived instead of deleted. |
| `lead_forms` | sí | — | 14 | MK-05. Public lead capture forms (fields as a JSON array) optionally tied to a campaign; the slug is unique per workspace. |
| `qr_codes` | sí | — | 13 | MK-09. Trackable QR codes owned by a workspace member (and optionally a campaign); the code is unique per workspace; scans never negative. |
| `referrals` | sí | — | 14 | §11 Referral, MK-08. A person or company that referred a lead, with status (pending to rewarded) and reward; the referral code is unique per workspace. |

Archivo: `supabase/migrations/20261127100600_crm_marketing.sql`

### Organización y seguridad

| Tabla | Tenant | Archivable | Columnas | PRD y propósito |
|---|---|---|---|---|
| `audit_log` | sí | — | 12 | RNF-07, CO-07, DD-13, DD-17. Append-only history of changes (who, what, before/after). UPDATE, DELETE and TRUNCATE are rejected for every role. |
| `invitations` | sí | — | 14 | §7 team.manage, §5.1. Pending invitations to join a workspace (only the token hash is stored). |
| `login_attempts` | global | — | 3 | RNF-01. Login throttling buckets (expires_at is epoch milliseconds). |
| `memberships` | sí | — | 11 | §11 Membership, §7. A user belongs to a workspace with exactly one role. |
| `mfa_factors` | global | — | 7 | RNF-01, §7 security.manage. TOTP factors; the secret lives in an external store (secret_ref). |
| `organizations` | sí | sí | 12 | §11 Organization, §5.1. Legal/commercial organization(s) inside a workspace. |
| `permissions` | global | — | 4 | §7, §11 Permission. Global catalog of permission keys and the scopes each one admits. |
| `role_permissions` | sí | — | 10 | §7. Permission matrix as data: which scope a role has on each permission (no row = no access). |
| `roles` | sí | sí | 12 | §11 Role, §7. Roles are data, never code constants. is_system roles cannot be deleted or re-keyed. |
| `sessions` | global | — | 9 | RNF-01, §7 security.manage. Global session store (only the token hash is stored). |
| `team_members` | sí | — | 6 | §7 team.manage, §5.1. Users of a team (must be workspace members). |
| `teams` | sí | sí | 10 | §7 team.manage, §5.1, CC-02. Commercial teams. |
| `users` | global | — | 11 | §11 User, §7. Global identity (no tenant). Access to a workspace is granted by crm.memberships. |
| `workspaces` | global | sí | 12 | §11 Workspace, RNF-06. Tenant root (its id is the tenant id). |

Archivo: `supabase/migrations/20261127100000_crm_foundation.sql`

### CRM núcleo (empresas y personas)

| Tabla | Tenant | Archivable | Columnas | PRD y propósito |
|---|---|---|---|---|
| `branches` | sí | sí | 15 | §11 Branch, CO-02. Branches/locations of a company; at most one active main branch. |
| `companies` | sí | sí | 25 | §11 Company, CO-01, CO-02, CO-04, CO-05, CO-07, CO-08, CO-09. Companies; archived instead of deleted; NIT unique among non-archived; at least one of legal_name/trade_name. |
| `consents` | sí | — | 15 | §11 Consent, PE-08, CM-12. Current consent per person, channel and purpose; history is kept in crm.audit_log. |
| `duplicate_candidates` | sí | — | 14 | CO-08, PE-09. Suspected duplicates for review. Pair is stored in canonical order (left_id < right_id). |
| `export_requests` | sí | — | 15 | §7 data.export, RNF-07. Exports are requested and approved/rejected; the decider is recorded. |
| `file_links` | sí | — | 7 | CO-05. Attaches a file to any entity (polymorphic entity_type + entity_id). |
| `files` | sí | — | 13 | CO-05. File metadata; the bytes live in object storage (storage_key). |
| `import_jobs` | sí | — | 14 | CO-10. Bulk import jobs with column mapping and a result report. |
| `people` | sí | sí | 18 | §11 Person, PE-01, PE-06, PE-09. People are independent of companies; links live in crm.relationships. |
| `person_emails` | sí | — | 12 | PE-05, CO-08. Multiple emails per person; exactly one may be primary. |
| `person_phones` | sí | — | 13 | PE-05, CM-01, CO-08. Phones in E.164 (WhatsApp flag); exactly one may be primary. |
| `relationships` | sí | — | 16 | §11 Relationship, CO-03, PE-02, PE-03, PE-04, PE-10. Person at a company with role, buyer flag and period; one primary contact per company while active. |
| `taggings` | sí | — | 7 | CO-09, DD-08. Polymorphic tag assignment (entity_type + entity_id, no FK by design). |
| `tags` | sí | — | 9 | CO-09, DD-08. Free-form labels applicable to any entity. |
| `territories` | sí | sí | 12 | §5.2, CO-02, LE-09. Geographic hierarchy (country > department > city > zone) used to segment companies and leads. |

Archivo: `supabase/migrations/20261127100100_crm_core.sql`

### Clientes y finanzas

| Tabla | Tenant | Archivable | Columnas | PRD y propósito |
|---|---|---|---|---|
| `capacity_plans` | sí | sí | 18 | §9 capacity planning. Commercial capacity estimates (rates are percentages 0-100); is_estimate defaults to true so estimates stay apart from actual results. |
| `commissions` | sí | — | 20 | §11 Commission, RE-05, §5.9. Seller commissions derived from a revenue event or deal and a commission rule; kept apart from revenue. Flow calculated -> approved -> paid (void from calculated |
| `customers` | sí | sí | 16 | §11 Customer, CS-01 to CS-05, CS-09, CS-11. A company that contracted a product (status onboarding/active/at_risk/churned/recovered); one live customer per company and product; churned requi |
| `health_scores` | sí | — | 8 | CS-12. Append-only customer health history: score 0-100, band (healthy/watch/at_risk/critical) and the factors that explain it. |
| `revenue_events` | sí | — | 20 | §11 RevenueEvent, RE-01 to RE-04, RE-06, §5.9. Revenue facts by kind (billing, collection, recurring, transactional, adjustment, refund); commissions and projections are never a kind; confir |
| `sales_goals` | sí | sí | 17 | §11 SalesGoal, CC-02, RE-07, §5.1. Goals for the workspace, a team or a user over a period; the scope decides whether team_id or user_id is set; period_end >= period_start; archived instead |
| `subscription_references` | sí | — | 20 | CS-04, CS-05, §12. Read-only mirror of a subscription held by an external billing system; unique per (integration, external id); mrr is a reference value, not an invoice. |

Archivo: `supabase/migrations/20261127100500_crm_customers_finance.sql`

### Catálogo de productos

| Tabla | Tenant | Archivable | Columnas | PRD y propósito |
|---|---|---|---|---|
| `commission_rules` | sí | — | 17 | §8, RE-05. Versioned commission rules by product, plan and role (rate_pct and/or fixed_amount); NULL scope means "any". |
| `offers` | sí | sí | 18 | §8, PI-07. Promotions, bundles and discounts of a product (optionally of one plan) with validity window and conditions. |
| `plans` | sí | sí | 14 | §11 Plan, §8. Commercial plans of a product with billing period and trial days; code unique per product. |
| `price_versions` | sí | — | 16 | §8 tarifas versionadas, §7 discounts.approve. Price history of a plan; approved versions never overlap (EXCLUDE gist); valid_to NULL means open ended. |
| `products` | sí | sí | 13 | §11 Product, §8. Sellable products (subscription, transactional, service, logistics); code unique per workspace; archived instead of deleted. |

Archivo: `supabase/migrations/20261127100200_crm_catalog.sql`

### Comunicación

| Tabla | Tenant | Archivable | Columnas | PRD y propósito |
|---|---|---|---|---|
| `conversations` | sí | sí | 19 | §11 Conversation, CM-01, CM-09, CM-10. Unified inbox thread per channel linked to person/company/lead/deal; unique per (integration, external_thread_id) when both are set. |
| `frequency_limits` | sí | — | 12 | CM-13. Maximum messages per channel and scope (person, company, workspace) within a period in hours; both numbers are positive; one active limit per channel and scope. |
| `message_templates` | sí | sí | 15 | CM-07. Reusable message templates per channel with variables; only approved templates are meant to be sent; external_template_id links the provider-approved template (e.g. WhatsApp). |
| `messages` | sí | — | 16 | §11 Message, CM-02, CM-03. Inbound/outbound messages of a conversation with delivery state and attachments; unique per (conversation, external_id) when set. |

Archivo: `supabase/migrations/20261127100700_crm_communication.sql`

### Inteligencia (descubrimiento)

| Tabla | Tenant | Archivable | Columnas | PRD y propósito |
|---|---|---|---|---|
| `data_sources` | sí | sí | 16 | §11 DataSource, DI-03, DI-04, DI-11. Origin of external data (api, scrape, manual, import) with terms reference, allowed flag and reliability 0-1; a scrape source can only be allowed when te |
| `discovery_candidates` | sí | sí | 24 | §5.4, DI-01,DI-02, DI-06, DI-07, DI-09, DI-10, DI-12, DI-13, DI-14. Businesses found by discovery, reviewed by a human before import; unique (workspace, dedupe_key); potential_score 0-100. D |
| `enrichments` | sí | — | 15 | §11 Enrichment, DI-08. Data proposed by a provider (fields + confidence 0-1) for a company, person, lead, deal or candidate; applied_at/applied_by only when status = applied. |
| `evidence` | sí | — | 13 | §11 Evidence, DI-05, DI-11. Provenance of an external fact: source, URL, extraction date, last verification and reliability 0-1 for a company, person, lead, deal or discovery candidate. |

Archivo: `supabase/migrations/20261127100800_crm_intelligence.sql`

### Ventas (prospectos y pipeline)

| Tabla | Tenant | Archivable | Columnas | PRD y propósito |
|---|---|---|---|---|
| `deal_items` | sí | — | 15 | PI-06, PI-07. Products/plans/offers negotiated in a deal with quantity, unit price and discount; the plan must belong to the product. |
| `deal_stage_history` | sí | — | 9 | PI-10, PI-12. Append-only history of deal stage movements (who, when, from/to) used for time-in-stage and funnel metrics. |
| `deals` | sí | sí | 25 | §11 Deal, PI-03 to PI-14. Opportunities in a pipeline stage; won/lost requires closed_at, lost requires a loss reason; the stage must belong to the pipeline. |
| `lead_scores` | sí | — | 8 | LE-02. Append-only history of lead score computations with the factors and rule version that explain each score. |
| `lead_sources` | sí | sí | 10 | LE-01, LE-03. Where a lead came from (web, form, referral, campaign, import, ...). |
| `leads` | sí | sí | 23 | §11 Lead, LE-01 to LE-12. Score 0-100, next action required while open, discard reason required when discarded, a person or a company required. |
| `loss_reasons` | sí | — | 10 | LE-10, PI-11. Catalog of reasons to discard a lead (kind lead) or lose a deal (kind deal). Deactivate instead of deleting. |
| `pipeline_stages` | sí | — | 12 | §11 PipelineStage, PI-02. Ordered stages of a pipeline (open/won/lost); (pipeline, position) unique and DEFERRABLE INITIALLY DEFERRED. |
| `pipelines` | sí | sí | 11 | §11 Pipeline, PI-01. Sales pipelines (optionally per product); at most one active default per workspace. |
| `proposal_approvals` | sí | — | 14 | §7 discounts.approve, PI-08. Discount approval requests on a proposal: who asked, who decided and when. |
| `proposal_items` | sí | — | 14 | PI-09. Line items of a proposal (catalog product/plan or free-text description). |
| `proposals` | sí | sí | 16 | PI-09. Versioned commercial proposals of a deal; number+version unique per workspace. |
| `scoring_rules` | sí | — | 12 | LE-02. Configurable lead scoring rules (criteria + weight), versioned so a score can be explained. |

Archivo: `supabase/migrations/20261127100300_crm_sales.sql`

### Integraciones

| Tabla | Tenant | Archivable | Columnas | PRD y propósito |
|---|---|---|---|---|
| `external_mappings` | sí | — | 12 | §11 ExternalMapping, §12. External ids are unique per integration and entity type. |
| `integrations` | sí | sí | 14 | §11 Integration, §12. External systems connected to a workspace; credentials only by secret_ref. |
| `webhook_deliveries` | sí | — | 18 | §12. Webhook event log; unique per (integration, event_id) so redelivered events are idempotent. |
| `webhooks` | sí | — | 13 | §11 Webhook, §12. Inbound endpoints and outbound subscriptions of an integration. |

Archivo: `supabase/migrations/20261127100150_crm_integrations.sql`

## Cobertura de entidades del PRD §11

Las 49 entidades del PRD §11 existen como tabla; lo comprueba `tests/db/invariants.test.mjs`. El modelo incluye además las tablas de apoyo que piden los requerimientos (por ejemplo `person_emails`, `deal_stage_history`, `proposals`, `webhook_deliveries`, `discovery_candidates`).

## Pruebas

```bash
npm run test:db   # 167 pruebas sobre PGlite, unos 40 s, sin Docker
```

