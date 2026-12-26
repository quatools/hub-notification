-- Ajoute, à côté de chaque ancienne clé Discord, la même clé propre à l'application
-- déjà liée à la fiche. Rien n'est modifié ni supprimé. Rejouable. Annulable par
-- 3_retour_arriere.sql. À lancer après 1_comptage.sql.
BEGIN;

-- Lignes ajoutées, pour pouvoir les retirer.
CREATE TABLE IF NOT EXISTS notifications.reprise_discord_par_application (
  identity_id UUID PRIMARY KEY,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE notifications.reprise_discord_par_application ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON notifications.reprise_discord_par_application FROM anon, authenticated;

DO $$
DECLARE
  -- Seules les applications de confiance qui transmettent un compte Discord.
  v_apps text[] := ARRAY['baas-esport'];
  v_n integer;
BEGIN
  WITH cles AS (
    SELECT i.recipient_id, i.value, i.is_verified FROM notifications.recipient_identities i
    WHERE i.kind = 'discord' AND i.app IS NULL AND i.is_key
  ), ajout AS (
    INSERT INTO notifications.recipient_identities (recipient_id, kind, app, value, is_verified, is_key)
    SELECT c.recipient_id, 'discord', a.app, c.value, c.is_verified, true
    FROM cles c CROSS JOIN unnest(v_apps) AS a(app)
    WHERE EXISTS (SELECT 1 FROM notifications.recipient_identities i
                  WHERE i.recipient_id = c.recipient_id AND i.kind = 'app' AND i.app = a.app)
       OR EXISTS (SELECT 1 FROM notifications.workflow_executions x JOIN notifications.events e ON e.slug = x.event_slug
                  WHERE x.recipient_id = c.recipient_id AND e.app = a.app)
       OR EXISTS (SELECT 1 FROM notifications.user_optouts o JOIN notifications.workflows w ON w.id = o.workflow_id
                  JOIN notifications.events e ON e.id = w.event_id
                  WHERE o.recipient_id = c.recipient_id AND e.app = a.app)
    ON CONFLICT DO NOTHING
    RETURNING id
  )
  INSERT INTO notifications.reprise_discord_par_application (identity_id) SELECT id FROM ajout;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RAISE NOTICE 'Clés ajoutées : %', v_n;
END;
$$;

COMMIT;
