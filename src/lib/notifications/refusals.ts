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

/** Adresses portées par chaque fiche, parmi celles fournies par cette app (ou anciennes, sans app). */
async function fichesByEmail(app: string, emails: string[]): Promise<Map<string, Set<string>>> {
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
  return emailsOf
}

/**
 * Choix liés à une ADRESSE, pour les destinataires connus par leur seul email. Un tel
 * destinataire a pu recevoir une fiche par envoi, ou avoir un compte relié : ses refus
 * (`${email}:${workflowId}`), son « ne pas déranger » et ses événements coupés
 * (`muted` : adresses) sont sur l'une de ces fiches.
 */
export async function choicesByEmail(
  app: string,
  emails: string[],
  workflowIds: string[],
  eventId: string
): Promise<{ refused: Set<string>; muted: Set<string> }> {
  const emailsOf = await fichesByEmail(app, emails)
  const ids = Array.from(emailsOf.keys())
  const refused = new Set<string>()
  for (const key of await refusalsOf(ids, workflowIds)) {
    const [recipientId, workflowId] = key.split(':')
    for (const email of emailsOf.get(recipientId) || []) refused.add(`${email}:${workflowId}`)
  }
  const muted = new Set<string>()
  for (const id of await mutedFiches(ids, eventId)) for (const email of emailsOf.get(id) || []) muted.add(email)
  return { refused, muted }
}

/** Fiches réclamées par un compte : elles portent déjà les choix de la personne. */
async function claimedFiches(recipientIds: string[]): Promise<Set<string>> {
  const claimed = new Set<string>()
  for (const ids of lots(Array.from(new Set(recipientIds)))) {
    const { data, error } = await createServiceClient()
      .schema('notifications')
      .from('recipients')
      .select('id, auth_user_id')
      .in('id', ids)
    if (error) throw new Error(`fiches illisibles : ${error.message}`)
    for (const r of (data as { id: string; auth_user_id: string | null }[] | null) || []) {
      if (r.auth_user_id) claimed.add(r.id)
    }
  }
  return claimed
}

/**
 * Fiches connues par leur seul email (ni membre d'app ni Discord) à la même adresse
 * qu'un membre désigné autrement. Un refus posé avant que l'app ne donne l'identifiant
 * du membre vaut toujours. Rien n'est rattaché.
 */
export async function emailOnlyToRespect(
  app: string,
  members: { recipientId: string; appUserId: string | null; discordId: string | null; email: string | null }[]
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  const address = (m: { email: string | null }) => String(m.email ?? '').trim().toLowerCase()
  const concerned = members.filter((m) => (m.appUserId || m.discordId) && address(m))
  if (concerned.length === 0) return out

  const emailsOf = await fichesByEmail(app, concerned.map(address))
  const known = new Set<string>()
  for (const ids of lots(Array.from(emailsOf.keys()))) {
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await createServiceClient()
        .schema('notifications')
        .from('recipient_identities')
        .select('recipient_id')
        .in('recipient_id', ids)
        .in('kind', ['app', 'discord'])
        .order('id')
        .range(from, from + PAGE - 1)
      if (error) throw new Error(`identités illisibles : ${error.message}`)
      const rows = (data as { recipient_id: string }[] | null) || []
      for (const r of rows) known.add(r.recipient_id)
      if (rows.length < PAGE) break
    }
  }

  const claimed = await claimedFiches(concerned.map((m) => m.recipientId))
  for (const m of concerned) {
    if (claimed.has(m.recipientId)) continue
    const ids = Array.from(emailsOf)
      .filter(([id, emails]) => id !== m.recipientId && !known.has(id) && emails.has(address(m)))
      .map(([id]) => id)
    if (ids.length > 0) out.set(m.recipientId, ids)
  }
  return out
}

/**
 * Anciennes clés Discord, sans application : elles ne désignent plus une fiche, mais
 * leurs refus comptent toujours. Rend, par membre non réclamé, les autres fiches dont
 * il faut respecter les refus. Rien n'est rattaché, aucun canal n'est ouvert.
 */
export async function fichesToRespect(
  app: string,
  members: { recipientId: string; appUserId: string | null; discordId: string | null }[]
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  const concerned = members.filter((m) => m.discordId)
  if (concerned.length === 0) return out
  const sb = () => createServiceClient().schema('notifications')

  const claimed = await claimedFiches(concerned.map((m) => m.recipientId))

  const holders: { recipient_id: string; app: string | null; value: string; is_key: boolean }[] = []
  for (const values of lots(Array.from(new Set(concerned.map((m) => String(m.discordId).trim()))))) {
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await sb()
        .from('recipient_identities')
        .select('recipient_id, app, value, is_key')
        .eq('kind', 'discord')
        .in('value', values)
        .order('id')
        .range(from, from + PAGE - 1)
      if (error) throw new Error(`identités illisibles : ${error.message}`)
      const rows = (data as typeof holders | null) || []
      holders.push(...rows)
      if (rows.length < PAGE) break
    }
  }

  for (const m of concerned) {
    if (claimed.has(m.recipientId)) continue
    const ids = holders
      .filter((h) => h.value === String(m.discordId).trim() && h.recipient_id !== m.recipientId)
      // Sans identifiant de membre, les autres fiches de la même app comptent aussi.
      .filter((h) => (h.app ? h.app === app && !m.appUserId : h.is_key))
      .map((h) => h.recipient_id)
    if (ids.length > 0) out.set(m.recipientId, Array.from(new Set([...(out.get(m.recipientId) || []), ...ids])))
  }
  return out
}

/** Fiches qui ont coupé cet événement : « ne pas déranger » ou événement désactivé. */
export async function mutedFiches(recipientIds: string[], eventId: string): Promise<Set<string>> {
  const muted = new Set<string>()
  const sb = () => createServiceClient().schema('notifications')
  for (const ids of lots(recipientIds)) {
    const [dnd, prefs] = await Promise.all([
      sb().from('recipients').select('id').in('id', ids).eq('dnd_enabled', true),
      sb().from('recipient_event_prefs').select('recipient_id').in('recipient_id', ids).eq('event_id', eventId).eq('is_enabled', false),
    ])
    if (dnd.error || prefs.error) throw new Error(`préférences illisibles : ${(dnd.error || prefs.error)!.message}`)
    for (const r of (dnd.data as { id: string }[] | null) || []) muted.add(r.id)
    for (const p of (prefs.data as { recipient_id: string }[] | null) || []) muted.add(p.recipient_id)
  }
  return muted
}

/** Fiches vers lesquelles les données de cette app ont été déplacées (migration 019). */
export async function movedTo(app: string, recipientIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  for (const ids of lots(recipientIds)) {
    const { data, error } = await createServiceClient()
      .schema('notifications')
      .from('recipient_moves')
      .select('from_id, to_id')
      .eq('app', app)
      .in('from_id', ids)
    // Table absente (migration pas encore lancée) : aucun déplacement n'a pu avoir lieu.
    if (error && ['PGRST205', '42P01'].includes((error as { code?: string }).code || '')) return out
    if (error) throw new Error(`déplacements illisibles : ${error.message}`)
    for (const m of (data as { from_id: string; to_id: string }[] | null) || []) {
      out.set(m.from_id, [...(out.get(m.from_id) || []), m.to_id])
    }
  }
  return out
}

/**
 * Fiches sur lesquelles un lien de désabonnement doit agir : celle du lien si elle
 * existe encore, et celles qui ont repris ses données. Vide = le lien ne désigne plus
 * personne.
 */
export async function refusalTargets(recipientId: string, workflowId: string): Promise<string[]> {
  const sb = createServiceClient().schema('notifications')
  const { data: wf, error } = await sb.from('workflows').select('id, events:event_id ( app )').eq('id', workflowId).maybeSingle()
  if (error) throw new Error(`workflow illisible : ${error.message}`)
  if (!wf) return []
  const app = (wf as unknown as { events: { app: string } | null }).events?.app

  const seen = new Set([recipientId])
  let next = [recipientId]
  while (app && next.length > 0) {
    next = Array.from((await movedTo(app, next)).values()).flat().filter((id) => !seen.has(id))
    next.forEach((id) => seen.add(id))
  }
  const { data, error: recError } = await sb.from('recipients').select('id').in('id', Array.from(seen))
  if (recError) throw new Error(`fiches illisibles : ${recError.message}`)
  return ((data as { id: string }[] | null) || []).map((r) => r.id)
}
