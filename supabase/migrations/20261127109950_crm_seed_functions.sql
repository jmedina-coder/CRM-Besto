-- NDcrm+ data model, finalization (T5): default data and workspace provisioning.
-- PRD: §5.5/§5.6 (default pipeline), §7 (roles are data), LE-10 (discard reasons), LE-11 (sources).
--
-- Everything here is DATA created per workspace, never code constants: names can be edited,
-- archived or replaced by each workspace. All functions are idempotent and owner-only
-- (provisioning is a privileged operation, not something crm_app may call).

-- Lead sources (LE-11), loss/discard reasons (LE-10, PI-11), default pipeline (PI-01, PI-02) and
-- starter scoring rules (LE-02). Safe to call again: existing rows are left untouched.
CREATE OR REPLACE FUNCTION crm.seed_sales_defaults(p_workspace uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_pipeline uuid;
BEGIN
  INSERT INTO crm.lead_sources (workspace_id, name, kind)
  SELECT p_workspace, s.name, s.kind
  FROM (VALUES
    ('Sitio web',         'web'),
    ('Formulario',        'form'),
    ('Referido',          'referral'),
    ('Campaña',           'campaign'),
    ('Importación',       'import'),
    ('Registro manual',   'manual'),
    ('Evento',            'event'),
    ('Descubrimiento',    'discovery'),
    ('Otro',              'other')
  ) AS s(name, kind)
  WHERE NOT EXISTS (
    SELECT 1 FROM crm.lead_sources x
    WHERE x.workspace_id = p_workspace AND lower(x.name) = lower(s.name) AND x.archived_at IS NULL
  );

  INSERT INTO crm.loss_reasons (workspace_id, kind, name)
  SELECT p_workspace, r.kind, r.name
  FROM (VALUES
    ('lead', 'Sin interés'),
    ('lead', 'Sin presupuesto'),
    ('lead', 'No se logró contactar'),
    ('lead', 'Datos incorrectos'),
    ('lead', 'Duplicado'),
    ('lead', 'Fuera de la zona de cobertura'),
    ('deal', 'Precio'),
    ('deal', 'Eligió a la competencia'),
    ('deal', 'Sin respuesta'),
    ('deal', 'No era el momento'),
    ('deal', 'Faltan funcionalidades')
  ) AS r(kind, name)
  WHERE NOT EXISTS (
    SELECT 1 FROM crm.loss_reasons x
    WHERE x.workspace_id = p_workspace AND x.kind = r.kind AND lower(x.name) = lower(r.name)
  );

  -- PRD §5.6: prospección, contacto, demostración, negociación, ganado o perdido.
  SELECT id INTO v_pipeline FROM crm.pipelines
  WHERE workspace_id = p_workspace AND is_default AND archived_at IS NULL;
  IF v_pipeline IS NULL THEN
    INSERT INTO crm.pipelines (workspace_id, name, is_default)
    VALUES (p_workspace, 'Pipeline comercial', true)
    RETURNING id INTO v_pipeline;
    INSERT INTO crm.pipeline_stages (workspace_id, pipeline_id, name, position, kind, default_probability) VALUES
      (p_workspace, v_pipeline, 'Prospección',  1, 'open',  10),
      (p_workspace, v_pipeline, 'Contacto',     2, 'open',  25),
      (p_workspace, v_pipeline, 'Demostración', 3, 'open',  50),
      (p_workspace, v_pipeline, 'Negociación',  4, 'open',  75),
      (p_workspace, v_pipeline, 'Ganado',       5, 'won',  100),
      (p_workspace, v_pipeline, 'Perdido',      6, 'lost',   0);
  END IF;

  -- Starter rules; the weights add up to at most 100 so a lead score stays in 0..100 (LE-02).
  INSERT INTO crm.scoring_rules (workspace_id, name, criteria, weight)
  SELECT p_workspace, r.name, r.criteria::jsonb, r.weight
  FROM (VALUES
    ('Tiene teléfono',                    '{"field":"person.phone","operator":"present"}',          15),
    ('Tiene correo',                      '{"field":"person.email","operator":"present"}',          10),
    ('Responsable de compra identificado','{"field":"relationship.is_buyer","operator":"is_true"}', 20),
    ('Actividad en los últimos 7 días',   '{"field":"lead.last_activity_at","operator":"within_days","value":7}', 20),
    ('Proviene de un referido',           '{"field":"lead.source.kind","operator":"equals","value":"referral"}',  20),
    ('Próxima acción agendada',           '{"field":"lead.next_action_at","operator":"present"}',   15)
  ) AS r(name, criteria, weight)
  WHERE NOT EXISTS (
    SELECT 1 FROM crm.scoring_rules x WHERE x.workspace_id = p_workspace AND x.name = r.name
  );
END
$$;
COMMENT ON FUNCTION crm.seed_sales_defaults(uuid) IS
  'Idempotent. Default lead sources, discard/loss reasons, pipeline with the PRD stages and starter scoring rules for one workspace.';

-- Creates a workspace with everything a new customer needs to start: default organization,
-- the five default roles with the PRD §7 matrix, and the sales defaults. When p_owner is given,
-- that user becomes an active founder. Returns the workspace id.
CREATE OR REPLACE FUNCTION crm.create_workspace(
  p_name   text,
  p_slug   text,
  p_owner  uuid DEFAULT NULL,
  p_locale text DEFAULT 'es'
) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  v_ws uuid;
BEGIN
  INSERT INTO crm.workspaces (name, slug, default_locale)
  VALUES (p_name, p_slug, p_locale)
  RETURNING id INTO v_ws;

  INSERT INTO crm.organizations (workspace_id, name, is_default)
  VALUES (v_ws, p_name, true);

  PERFORM crm.seed_security_defaults(v_ws);
  PERFORM crm.seed_sales_defaults(v_ws);

  IF p_owner IS NOT NULL THEN
    INSERT INTO crm.memberships (workspace_id, user_id, role_id)
    SELECT v_ws, p_owner, r.id FROM crm.roles r WHERE r.workspace_id = v_ws AND r.key = 'founder';
  END IF;
  RETURN v_ws;
END
$$;
COMMENT ON FUNCTION crm.create_workspace(text, text, uuid, text) IS
  'Provisions a workspace: default organization, roles and permission matrix (PRD §7), sales defaults and an optional founder membership. Owner-only. PRD: RNF-06, §7, §5.6.';

-- Provisioning is a privileged operation: only the database owner may run these.
REVOKE EXECUTE ON FUNCTION crm.seed_security_defaults(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION crm.seed_sales_defaults(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION crm.create_workspace(text, text, uuid, text) FROM PUBLIC;
