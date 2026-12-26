/**
 * Un membre peut recevoir les messages d'une org sur SES comptes (canal perso :
 * org_id nul). L'org voit que l'envoi a eu lieu, jamais l'adresse choisie.
 */
export const PERSONAL_LABEL = 'Compte choisi par le membre'
export const PERSONAL_ERROR = 'Échec de livraison sur le compte choisi par le membre'

interface LogRow {
  channels?: unknown
  channel_id?: string | null
  destination?: string | null
  error_message?: string | null
}

/** Ligne d'historique telle qu'une org peut la voir. `channels` doit porter org_id. */
export function forOrgView<T extends LogRow>(row: T): T {
  const ch = row.channels as { type: string; label: string | null; org_id: string | null } | null | undefined
  if (ch?.org_id) return { ...row, channels: { type: ch.type, label: ch.label } }
  // Canal supprimé depuis : on ne sait plus s'il était personnel, donc on masque.
  return {
    ...row,
    ...('channel_id' in row ? { channel_id: null } : {}),
    ...('destination' in row ? { destination: null } : {}),
    channels: ch ? { type: ch.type, label: PERSONAL_LABEL } : null,
    error_message: row.error_message && ch ? PERSONAL_ERROR : row.error_message ? 'Échec de livraison' : null,
  }
}
