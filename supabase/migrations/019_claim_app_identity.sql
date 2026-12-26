-- 019_claim_app_identity.sql
-- Rattachement d'une identité d'app à un compte hub, en UNE transaction et limité
-- à l'app signataire : tout passe, ou rien ne change. Additif : aucune colonne ni
-- ligne existante n'est modifiée par cette migration. Rejouable.
--
-- À lancer AVANT le déploiement du code qui appelle claim_app_identity.
-- Retour arrière (après retour au code précédent) :
--   DROP FUNCTION IF EXISTS notifications.claim_app_identity(uuid, text, text, text, text, text);
--   Garder recipient_moves : les anciens liens de désabonnement s'en servent.

-- Où sont passées les données d'une app après un rattachement. Un ancien lien de
-- désabonnement désigne `from_id` : son refus doit atteindre `to_id`.
-- from_id sans clé étrangère : la fiche d'origine peut ne plus exister.
CREATE TABLE IF NOT EXISTS notifications.recipient_moves (
  from_id    UUID NOT NULL,
  app        TEXT NOT NULL,
  to_id      UUID NOT NULL REFERENCES notifications.recipients(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (from_id, app, to_id)
);
CREATE INDEX IF NOT EXISTS idx_recipient_moves_to ON notifications.recipient_moves(to_id);
ALTER TABLE notifications.recipient_moves ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON notifications.recipient_moves FROM anon, authenticated;
GRANT ALL ON notifications.recipient_moves TO service_role;

-- Renvoie 'ok', ou 'taken' si l'identité appartient à un autre compte (rien n'est modifié).
-- p_discord_id et p_email (déclarés par l'app) ne servent qu'à retrouver des REFUS à respecter.
CREATE OR REPLACE FUNCTION notifications.claim_app_identity(
  p_auth_user_id uuid,
  p_app          text,
  p_app_user_id  text,
  p_name         text DEFAULT NULL,
  p_email        text DEFAULT NULL,
  p_discord_id   text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = notifications, pg_temp
AS $$
DECLARE
  v_keep     uuid;
  v_from     uuid;
  v_owner    uuid;
  v_discords text[];
  v_sources  uuid[];
BEGIN
  IF p_auth_user_id IS NULL OR COALESCE(p_app, '') = '' OR COALESCE(p_app_user_id, '') = '' THEN
    RAISE EXCEPTION 'claim_app_identity: paramètres incomplets';
  END IF;

  -- Un seul rattachement à la fois pour une même identité.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_app || ':' || p_app_user_id, 19));

  SELECT r.id, r.auth_user_id INTO v_from, v_owner
  FROM recipient_identities i JOIN recipients r ON r.id = i.recipient_id
  WHERE i.kind = 'app' AND i.app = p_app AND i.value = p_app_user_id AND i.is_key
  FOR UPDATE OF r;

  IF v_owner IS NOT NULL AND v_owner <> p_auth_user_id THEN
    RETURN 'taken';
  END IF;

  INSERT INTO recipients (auth_user_id, is_claimed, display_name)
  VALUES (p_auth_user_id, true, p_name)
  ON CONFLICT (auth_user_id) DO UPDATE
    SET is_claimed = true, display_name = COALESCE(EXCLUDED.display_name, recipients.display_name)
  RETURNING id INTO v_keep;

  IF v_from = v_keep THEN
    v_from := NULL;
  END IF;

  -- 1. Refus à reprendre, pour les événements de CETTE app seulement : ceux de la
  --    fiche flottante, des anciennes fiches portant le même compte Discord, et des
  --    fiches connues par ce seul email.
  SELECT array_agg(DISTINCT d) INTO v_discords
  FROM (
    SELECT p_discord_id AS d
    UNION ALL SELECT discord_id_for_user(p_auth_user_id)
    UNION ALL SELECT i.value FROM recipient_identities i
      WHERE i.recipient_id = v_from AND i.kind = 'discord' AND (i.app IS NULL OR i.app = p_app)
  ) s
  WHERE d IS NOT NULL AND d <> '';

  SELECT array_agg(DISTINCT id) INTO v_sources
  FROM (
    SELECT v_from AS id
    UNION ALL SELECT i.recipient_id FROM recipient_identities i
      WHERE i.kind = 'discord' AND i.app IS NULL AND i.is_key AND i.value = ANY (v_discords)
    UNION ALL SELECT i.recipient_id FROM recipient_identities i
      JOIN recipients r ON r.id = i.recipient_id AND r.auth_user_id IS NULL
      WHERE i.kind = 'email' AND (i.app IS NULL OR i.app = p_app) AND i.value = lower(trim(p_email))
        AND NOT EXISTS (SELECT 1 FROM recipient_identities k
                        WHERE k.recipient_id = i.recipient_id AND k.kind IN ('app', 'discord'))
  ) s
  WHERE id IS NOT NULL AND id <> v_keep;

  IF v_sources IS NOT NULL THEN
    -- user_id reste vide : seule l'unicité (recipient_id, workflow_id) peut écarter
    -- une ligne, et dans ce cas la personne a déjà ce refus.
    INSERT INTO user_optouts (recipient_id, workflow_id, reason, reason_at, created_at)
    SELECT DISTINCT ON (o.workflow_id) v_keep, o.workflow_id, o.reason, o.reason_at, o.created_at
    FROM user_optouts o
    JOIN workflows w ON w.id = o.workflow_id
    JOIN events e ON e.id = w.event_id AND e.app = p_app
    WHERE o.recipient_id = ANY (v_sources)
    ORDER BY o.workflow_id, o.created_at
    ON CONFLICT DO NOTHING;

    -- « Ne pas déranger » et événements coupés deviennent des événements coupés.
    -- Un choix déjà fait par la personne n'est pas remplacé.
    INSERT INTO recipient_event_prefs (recipient_id, event_id, is_enabled)
    SELECT v_keep, e.id, false
    FROM events e
    WHERE e.app = p_app AND (
      EXISTS (SELECT 1 FROM recipients r WHERE r.id = ANY (v_sources) AND r.dnd_enabled)
      OR EXISTS (SELECT 1 FROM recipient_event_prefs p
                 WHERE p.recipient_id = ANY (v_sources) AND p.event_id = e.id AND NOT p.is_enabled)
    )
    ON CONFLICT DO NOTHING;

    INSERT INTO recipient_moves (from_id, app, to_id)
    SELECT s, p_app, v_keep FROM unnest(v_sources) s
    ON CONFLICT DO NOTHING;
  END IF;

  -- 2. Historique et identités de l'app, depuis la fiche flottante seulement.
  IF v_from IS NOT NULL THEN
    UPDATE workflow_executions x SET recipient_id = v_keep
    WHERE x.recipient_id = v_from
      AND x.event_slug IN (SELECT e.slug FROM events e WHERE e.app = p_app);

    UPDATE recipient_identities SET recipient_id = v_keep
    WHERE recipient_id = v_from AND app = p_app;

    DELETE FROM user_optouts o USING workflows w, events e
    WHERE o.recipient_id = v_from AND w.id = o.workflow_id AND e.id = w.event_id AND e.app = p_app;

    -- Fiche vide (plus d'app, d'historique, de refus ni d'ancienne clé Discord) : retirée.
    DELETE FROM recipients r
    WHERE r.id = v_from AND r.auth_user_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM recipient_identities i WHERE i.recipient_id = r.id AND i.is_key)
      AND NOT EXISTS (SELECT 1 FROM workflow_executions x WHERE x.recipient_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM user_optouts o WHERE o.recipient_id = r.id);
  END IF;

  -- 3. L'identité appartient à la personne ; l'email reste un indice de l'app.
  INSERT INTO recipient_identities (recipient_id, kind, app, value, is_key)
  VALUES (v_keep, 'app', p_app, p_app_user_id, true)
  ON CONFLICT DO NOTHING;
  IF COALESCE(p_email, '') <> '' THEN
    INSERT INTO recipient_identities (recipient_id, kind, app, value, is_key)
    SELECT v_keep, 'email', p_app, lower(trim(p_email)), false
    WHERE NOT EXISTS (
      SELECT 1 FROM recipient_identities i
      WHERE i.recipient_id = v_keep AND i.kind = 'email' AND i.app = p_app AND i.value = lower(trim(p_email))
    );
  END IF;

  -- Un envoi simultané a pu créer l'identité ailleurs : on annule tout, à relancer.
  IF NOT EXISTS (
    SELECT 1 FROM recipient_identities i
    WHERE i.kind = 'app' AND i.app = p_app AND i.value = p_app_user_id AND i.is_key AND i.recipient_id = v_keep
  ) THEN
    RAISE EXCEPTION 'claim_app_identity: identité prise pendant le rattachement';
  END IF;

  RETURN 'ok';
END;
$$;

REVOKE ALL ON FUNCTION notifications.claim_app_identity(uuid, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION notifications.claim_app_identity(uuid, text, text, text, text, text) TO service_role;
