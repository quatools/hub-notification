import { createServiceClient } from '@/lib/supabase/server'

/**
 * Lecture des refus (désabonnements). Toute erreur de lecture est levée : sans
 * savoir qui a refusé, on n'envoie pas.
 */

const PAGE = 500 // sous la limite de lignes de PostgREST
const LOT = 100 // valeurs par filtre `in`, pour des adresses de requête courtes

function lots<T>(values: T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < values.length; i += LOT) out.push(values.slice(i, i + LOT))
  return out
}

/** Refus posés par ces fiches : `${recipientId}:${workflowId}`. */
export async function refusalsOf(recipientIds: string[], workflowIds: string[]): Promise<Set<string>> {
  const found = new Set<string>()
  if (workflowIds.length === 0) return found
  for (const ids of lots(recipientIds)) {
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await createServiceClient()
        .schema('notifications')
        .from('user_optouts')
        .select('recipient_id, workflow_id')
        .in('recipient_id', ids)
        .in('workflow_id', workflowIds)
        .order('id')
        .range(from, from + PAGE - 1)
      if (error) throw new Error(`refus illisibles : ${error.message}`)
      const rows = (data as { recipient_id: string; workflow_id: string }[] | null) || []
      for (const o of rows) found.add(`${o.recipient_id}:${o.workflow_id}`)
      if (rows.length < PAGE) break
    }
  }
  return found
}

/**
 * Refus liés à une ADRESSE : `${email}:${workflowId}`. Un destinataire connu par
 * son seul email a pu recevoir une fiche par envoi : son refus est sur l'une d'elles.
 * On ne lit que les adresses fournies par cette app (ou anciennes, sans app).
 */
export async function refusalsByEmail(app: string, emails: string[], workflowIds: string[]): Promise<Set<string>> {
  const emailsOf = new Map<string, Set<string>>()
  for (const values of lots(Array.from(new Set(emails)))) {
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await createServiceClient()
        .schema('notifications')
        .from('recipient_identities')
        .select('recipient_id, app, value')
        .eq('kind', 'email')
        .in('value', values)
        .order('id')
        .range(from, from + PAGE - 1)
      if (error) throw new Error(`adresses illisibles : ${error.message}`)
      const rows = (data as { recipient_id: string; app: string | null; value: string }[] | null) || []
      for (const r of rows) {
        if (r.app && r.app !== app) continue
        emailsOf.set(r.recipient_id, (emailsOf.get(r.recipient_id) ?? new Set()).add(r.value))
      }
      if (rows.length < PAGE) break
    }
  }
  const found = new Set<string>()
  for (const key of await refusalsOf(Array.from(emailsOf.keys()), workflowIds)) {
    const [recipientId, workflowId] = key.split(':')
    for (const email of emailsOf.get(recipientId) || []) found.add(`${email}:${workflowId}`)
  }
  return found
}
