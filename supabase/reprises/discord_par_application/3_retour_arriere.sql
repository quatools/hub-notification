-- Retire exactement les clés ajoutées par 2_reprise.sql, et rien d'autre. Rejouable.
-- Les anciennes clés n'ont jamais été touchées. Le journal reste, vide.
BEGIN;
DELETE FROM notifications.recipient_identities i
USING notifications.reprise_discord_par_application r WHERE i.id = r.identity_id;
DELETE FROM notifications.reprise_discord_par_application;
COMMIT;
