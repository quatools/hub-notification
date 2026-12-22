import { createServiceClient } from '@/lib/supabase/server'

/**
 * Résolution du destinataire canonique (CDC v2).
 * Une "personne" du hub, ancrée sur auth.users quand elle s'est connectée,
 * sinon "flottante". L'email est un INDICE (jamais une clé de fusion).
 *
 * Cloisonnement : une app ne fait foi que pour SES identifiants. Un compte Discord
 * ou un email qu'elle déclare reste une donnée de cette app (colonne `app`) et ne
 * désigne jamais la fiche créée par une autre. Le lien entre apps passe par le
 * compte hub : la même session réclame chaque identité (claimAppIdentity).
 */

export interface RecipientDescriptor {
  authUserId?: string | null   // session hub (auth.users.id)
  app?: string | null          // ex: 'baas-esport'
  appUserId?: string | null    // id du membre côté app
  discordId?: string | null
  email?: string | null
  name?: string | null
}

export interface ResolvedRecipient {
  recipientId: string
  created: boolean
}

function schema() {
  return createServiceClient().schema('notifications')
}

/** Recipient portant une identité-clé (app|discord) donnée, sinon null. */
async function findByKeyIdentity(
  kind: 'app' | 'discord' | 'email',
  app: string,
  value: string
): Promise<string | null> {
  const { data } = await schema()
    .from('recipient_identities')
    .select('recipient_id')
    .eq('kind', kind)
    .eq('app', app)
    .eq('value', value)
    .eq('is_key', true)
    .limit(1)
    .maybeSingle()
  return (data as { recipient_id?: string } | null)?.recipient_id ?? null
}

/**
 * Fiche d'un destinataire connu par son SEUL email dans cette app : toujours la
 * même d'un envoi à l'autre, pour que ses refus tiennent. L'adresse n'est clé que
 * dans ce cas et dans cette app ; elle ne relie jamais deux personnes connues.
 */
async function resolveByEmail(app: string, email: string, name: string | null): Promise<ResolvedRecipient> {
  const known = await findByKeyIdentity('email', app, email)
  if (known) {
    if (name) await schema().from('recipients').update({ display_name: name }).eq('id', known)
    return { recipientId: known, created: false }
  }
  const { data, error } = await schema().from('recipients').insert({ display_name: name }).select('id').single()
  if (error || !data) throw new Error(`resolveByEmail: création impossible (${error?.message || 'inconnue'})`)
  const id = (data as { id: string }).id
  const { error: keyError } = await schema()
    .from('recipient_identities')
    .insert({ recipient_id: id, kind: 'email', app, value: email, is_key: true })
  if (!keyError) return { recipientId: id, created: true }

  // Deux envois simultanés : l'autre a créé la fiche, on prend la sienne.
  await schema().from('recipients').delete().eq('id', id)
  const winner = await findByKeyIdentity('email', app, email)
  if (!winner) throw new Error(`resolveByEmail: ${keyError.message}`)
  return { recipientId: winner, created: false }
}

/** Rattache une identité à une personne (idempotent). */
async function ensureIdentity(
  recipientId: string,
  kind: 'app' | 'discord' | 'email' | 'phone',
  app: string,
  value: string,
  isKey: boolean
): Promise<void> {
  const { data: existing } = await schema()
    .from('recipient_identities')
    .select('id')
    .eq('recipient_id', recipientId)
    .eq('kind', kind)
    .eq('app', app)
    .eq('value', value)
    .limit(1)
    .maybeSingle()
  if (existing) return

  const { error } = await schema()
    .from('recipient_identities')
    .insert({ recipient_id: recipientId, kind, app, value, is_key: isKey })
  // 23505 = identité-clé déjà prise par une autre personne (course) → on ignore
  if (error && (error as { code?: string }).code !== '23505') {
    console.error('ensureIdentity:', error)
  }
}

/**
 * Résout (ou crée) le destinataire d'un descripteur.
 * Ordre de résolution : auth_user_id → app:appUserId → compte Discord déclaré par
 * cette app (seulement sans appUserId) → création flottante.
 * Les coordonnées fournies sont rattachées en indices de cette app.
 */
export async function resolveRecipient(d: RecipientDescriptor): Promise<ResolvedRecipient> {
  const app = d.app?.toString().trim() || null
  const appUserId = d.appUserId?.toString().trim() || null
  const discordId = d.discordId?.toString().trim() || null
  const email = d.email?.toString().trim().toLowerCase() || null
  const authUserId = d.authUserId?.toString().trim() || null
  const name = d.name?.toString().trim() || null
  // Sans identifiant de membre, le compte Discord sert de clé, dans cette app seulement.
  const discordIsKey = !appUserId

  if (app && email && !appUserId && !discordId && !authUserId) return resolveByEmail(app, email, name)

  let recipientId: string | null = null
  let created = false

  // 1. par auth_user_id (session hub)
  if (authUserId) {
    const { data } = await schema()
      .from('recipients')
      .select('id')
      .eq('auth_user_id', authUserId)
      .maybeSingle()
    recipientId = (data as { id?: string } | null)?.id ?? null
  }
  // 2. par identité app (clé)
  if (!recipientId && app && appUserId) {
    recipientId = await findByKeyIdentity('app', app, appUserId)
  }
  // 3. par compte Discord déclaré par la même app
  if (!recipientId && app && discordId && discordIsKey) {
    recipientId = await findByKeyIdentity('discord', app, discordId)
  }

  // 4. création flottante
  if (!recipientId) {
    const { data, error } = await schema()
      .from('recipients')
      .insert({ display_name: name, auth_user_id: authUserId })
      .select('id')
      .single()
    if (error || !data) {
      throw new Error(`resolveRecipient: création impossible (${error?.message || 'inconnue'})`)
    }
    recipientId = (data as { id: string }).id
    created = true
  } else if (name) {
    // Une app ne renomme pas une fiche que son titulaire a réclamée.
    await schema().from('recipients').update({ display_name: name }).eq('id', recipientId).is('auth_user_id', null)
  }

  if (app) {
    if (appUserId) await ensureIdentity(recipientId, 'app', app, appUserId, true)
    if (discordId) await ensureIdentity(recipientId, 'discord', app, discordId, discordIsKey)
    if (email) await ensureIdentity(recipientId, 'email', app, email, false)
  }

  return { recipientId, created }
}

/** L'identité d'app appartient déjà à un autre compte hub. */
export class IdentityTakenError extends Error {
  constructor() {
    super('Identité déjà reliée à un autre compte')
  }
}

/** À qui est reliée cette identité d'app, vue par ce compte hub ? */
export async function appIdentityState(
  authUserId: string,
  app: string,
  appUserId: string
): Promise<'mine' | 'taken' | 'free'> {
  const holder = await findByKeyIdentity('app', app, appUserId)
  if (!holder) return 'free'
  const { data } = await schema().from('recipients').select('auth_user_id').eq('id', holder).maybeSingle()
  const owner = (data as { auth_user_id?: string | null } | null)?.auth_user_id
  if (!owner) return 'free'
  return owner === authUserId ? 'mine' : 'taken'
}

function check(step: string, error: { message: string } | null): void {
  if (error) throw new Error(`rattachement (${step}) : ${error.message}`)
}

/**
 * Déplace d'une fiche flottante vers une personne ce qui relève d'UNE app :
 * historique et refus de ses événements, puis ses identités (en dernier : après
 * un échec, relancer le rattachement reprend le travail). Ce qui vient d'une autre
 * app reste sur la fiche d'origine, réclamable depuis cette autre app.
 */
async function moveAppData(fromId: string, toId: string, app: string): Promise<void> {
  const sb = schema()
  const { data: evs, error: evErr } = await sb.from('events').select('id, slug').eq('app', app)
  check('événements', evErr)
  const events = (evs as { id: string; slug: string }[] | null) || []

  if (events.length > 0) {
    const { error } = await sb
      .from('workflow_executions')
      .update({ recipient_id: toId })
      .eq('recipient_id', fromId)
      .in('event_slug', events.map((e) => e.slug))
    check('historique', error)
  }

  const { data: outs, error: outErr } = await sb
    .from('user_optouts')
    .select('id, workflow_id')
    .eq('recipient_id', fromId)
  check('refus', outErr)
  const optouts = (outs as { id: string; workflow_id: string }[] | null) || []
  if (optouts.length > 0) {
    const eventIds = new Set(events.map((e) => e.id))
    const { data: wfs, error: wfErr } = await sb
      .from('workflows')
      .select('id, event_id')
      .in('id', optouts.map((o) => o.workflow_id))
    check('refus', wfErr)
    const ofApp = new Set(
      ((wfs as { id: string; event_id: string }[] | null) || []).filter((w) => eventIds.has(w.event_id)).map((w) => w.id)
    )
    for (const o of optouts) {
      if (!ofApp.has(o.workflow_id)) continue
      const { error } = await sb.from('user_optouts').update({ recipient_id: toId }).eq('id', o.id)
      // 23505 = refus déjà posé par la personne : le doublon disparaît.
      if ((error as { code?: string } | null)?.code === '23505') {
        await sb.from('user_optouts').delete().eq('id', o.id)
      } else check('refus', error)
    }
  }

  const { error: idErr } = await sb
    .from('recipient_identities')
    .update({ recipient_id: toId })
    .eq('recipient_id', fromId)
    .eq('app', app)
  check('identité', idErr)

  // Fiche vide : plus aucune app, ni historique, ni refus → on la retire.
  const leftovers = await Promise.all([
    sb.from('recipient_identities').select('id').eq('recipient_id', fromId).eq('kind', 'app').limit(1),
    sb.from('workflow_executions').select('id').eq('recipient_id', fromId).limit(1),
    sb.from('user_optouts').select('id').eq('recipient_id', fromId).limit(1),
  ])
  if (leftovers.every((r) => !r.error && (r.data || []).length === 0)) {
    await sb.from('recipients').delete().eq('id', fromId).is('auth_user_id', null)
  }
}

/**
 * Rattache une identité d'app à la personne hub authentifiée (claim).
 * - garantit la personne ancrée sur auth.users (la crée au besoin, is_claimed) ;
 * - reprend, de la fiche flottante qui porte cette identité, ce qui vient de l'app ;
 * - refuse (IdentityTakenError) si l'identité est reliée à un autre compte.
 * Le jeton ne prouve que `app:appUserId` : aucune autre coordonnée ne sert de clé.
 * Retourne le recipient_id canonique.
 */
export async function claimAppIdentity(
  authUserId: string,
  name: string | null,
  ident: { app: string; appUserId: string; email?: string | null }
): Promise<string> {
  const sb = schema()
  if ((await appIdentityState(authUserId, ident.app, ident.appUserId)) === 'taken') {
    throw new IdentityTakenError()
  }

  // 1. Personne ancrée auth.users (créée si besoin)
  const { data: existing } = await sb
    .from('recipients')
    .select('id')
    .eq('auth_user_id', authUserId)
    .maybeSingle()

  let keepId = (existing as { id?: string } | null)?.id ?? null
  if (!keepId) {
    const { data, error } = await sb
      .from('recipients')
      .insert({ auth_user_id: authUserId, is_claimed: true, display_name: name })
      .select('id')
      .single()
    if (error || !data) throw new Error(`claimAppIdentity: création personne impossible (${error?.message})`)
    keepId = (data as { id: string }).id
  } else {
    await sb
      .from('recipients')
      .update({ is_claimed: true, ...(name ? { display_name: name } : {}) })
      .eq('id', keepId)
  }

  // 2. Fiche flottante portant l'identité de l'app → reprendre ce qui vient de l'app
  const holder = await findByKeyIdentity('app', ident.app, ident.appUserId)
  if (holder && holder !== keepId) await moveAppData(holder, keepId, ident.app)

  // 3. Rattacher l'identité à la personne canonique (email = indice)
  await ensureIdentity(keepId, 'app', ident.app, ident.appUserId, true)
  if (ident.email) await ensureIdentity(keepId, 'email', ident.app, ident.email.toLowerCase(), false)

  // Vérification finale : une course a pu donner l'identité à une autre fiche.
  if ((await findByKeyIdentity('app', ident.app, ident.appUserId)) !== keepId) throw new IdentityTakenError()

  return keepId
}
