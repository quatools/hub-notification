-- LECTURE SEULE. Anciennes clés Discord (sans application) et ce que la reprise ferait.
-- À lire avant 2_reprise.sql : les applications listées ici mais absentes de la
-- reprise (tableau v_apps) ne sont PAS reprises.
BEGIN TRANSACTION READ ONLY;

WITH cles AS (
  SELECT i.recipient_id, i.value FROM notifications.recipient_identities i
  WHERE i.kind = 'discord' AND i.app IS NULL AND i.is_key
), liens AS (
  SELECT c.recipient_id, c.value, i.app FROM cles c
    JOIN notifications.recipient_identities i ON i.recipient_id = c.recipient_id AND i.kind = 'app'
  UNION
  SELECT c.recipient_id, c.value, e.app FROM cles c
    JOIN notifications.workflow_executions x ON x.recipient_id = c.recipient_id
    JOIN notifications.events e ON e.slug = x.event_slug
  UNION
  SELECT c.recipient_id, c.value, e.app FROM cles c
    JOIN notifications.user_optouts o ON o.recipient_id = c.recipient_id
    JOIN notifications.workflows w ON w.id = o.workflow_id
    JOIN notifications.events e ON e.id = w.event_id
), etat AS (
  SELECT l.*,
    EXISTS (SELECT 1 FROM notifications.recipient_identities d WHERE d.kind = 'discord' AND d.is_key
            AND d.app = l.app AND d.value = l.value AND d.recipient_id = l.recipient_id) AS deja_reprise,
    EXISTS (SELECT 1 FROM notifications.recipient_identities d WHERE d.kind = 'discord' AND d.is_key
            AND d.app = l.app AND d.value = l.value AND d.recipient_id <> l.recipient_id) AS prise_ailleurs,
    EXISTS (SELECT 1 FROM notifications.user_optouts o WHERE o.recipient_id = l.recipient_id) AS avec_refus
  FROM liens l
)
SELECT app,
  count(*) AS fiches,
  count(*) FILTER (WHERE avec_refus) AS dont_avec_refus,
  count(*) FILTER (WHERE deja_reprise) AS deja_reprises,
  count(*) FILTER (WHERE prise_ailleurs) AS prises_par_une_autre_fiche,
  count(*) FILTER (WHERE NOT deja_reprise AND NOT prise_ailleurs) AS a_ajouter
FROM etat GROUP BY app
UNION ALL
SELECT '(aucune application connue)', count(*),
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM notifications.user_optouts o WHERE o.recipient_id = c.recipient_id)), 0, 0, 0
FROM cles c WHERE NOT EXISTS (SELECT 1 FROM liens l WHERE l.recipient_id = c.recipient_id)
ORDER BY 1;

ROLLBACK;
