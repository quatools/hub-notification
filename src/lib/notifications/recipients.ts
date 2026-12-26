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
  const { data, error } = await schema()
    .from('recipient_identities')
    .select('recipient_id')
    .eq('kind', kind)
    .eq('app', app)
    .eq('value', value)
    .eq('is_key', true)
    .limit(1)
    .maybeSingle()
  // Une lecture en échec n'est pas une absence : créer une fiche ferait oublier les refus.
  if (error) throw new Error(`identité illisible : ${error.message}`)
  return (data as { recipient_id?: string } | null)?.recipient_id ?? null
}

/**
 * Crée une fiche flottante avec son identité-clé. Si un envoi simultané a créé la
 * même clé, on prend sa fiche : une personne n'a jamais deux fiches dans une app.
 */
async function createWithKey(
  kind: 'app' | 'discord' | 'email',
  app: string,
  value: string,
  name: string | null
): Promise<ResolvedRecipient> {
  const { data, error } = await schema().from('recipients').insert({ display_name: name }).select('id').single()
  if (error || !data) throw new Error(`createWithKey: création impossible (${error?.message || 'inconnue'})`)
  const id = (data as { id: string }).id
  const { error: keyError } = await schema()
    .from('recipient_identities')
    .insert({ recipient_id: id, kind, app, value, is_key: true })
  if (!keyError) return { recipientId: id, created: true }

  await schema().from('recipients').delete().eq('id', id)
  const winner = await findByKeyIdentity(kind, app, value)
  if (!winner) throw new Error(`createWithKey: ${keyError.message}`)
  return { recipientId: winner, created: false }
}

/**
 * Fiche de cette app qui porte ce compte Discord comme clé. Quand l'app donne aussi
 * un identifiant de membre inconnu, la fiche ne convient que si elle n'est encore
 * reliée à aucun membre de l'app : deux membres ne partagent jamais une fiche.
 */
async function findByDiscord(app: string, discordId: string, appUserId: string | null): Promise<string | null> {
  const holder = await findByKeyIdentity('discord', app, discordId)
  if (!holder || !appUserId) return holder
  const { data, error } = await schema()
    .from('recipient_identities')
    .select('id')
    .eq('recipient_id', holder)
    .eq('kind', 'app')
    .eq('app', app)
    .limit(1)
  if (error) throw new Error(`identité illisible : ${error.message}`)
  return (data || []).length > 0 ? null : holder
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
 * Ordre de résolution : auth_user_id → app:appUserId → compte Discord connu de
 * cette app → email, s'il est seul → création flottante. Un destinataire connu par
 * son SEUL email garde la même fiche d'un envoi à l'autre, pour que ses refus
 * tiennent ; l'adresse n'est clé que dans ce cas et dans cette app.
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
  const emailIsKey = !appUserId && !discordId

  let recipientId: string | null = null
  let created = false

  // 1. par auth_user_id (session hub)
  if (authUserId) {
    const { data, error } = await schema()
      .from('recipients')
      .select('id')
      .eq('auth_user_id', authUserId)
      .maybeSingle()
    if (error) throw new Error(`fiche illisible : ${error.message}`)
    recipientId = (data as { id?: string } | null)?.id ?? null
  }
  // 2. par identité app (clé)
  if (!recipientId && app && appUserId) {
    recipientId = await findByKeyIdentity('app', app, appUserId)
  }
  // 3. par compte Discord connu de la même app
  if (!recipientId && app && discordId) recipientId = await findByDiscord(app, discordId, appUserId)
  // 4. par email seul, dans la même app
  if (!recipientId && app && email && emailIsKey) recipientId = await findByKeyIdentity('email', app, email)

  // 5. création flottante, sur l'identifiant le plus sûr
  const key = appUserId ? (['app', appUserId] as const) : discordId ? (['discord', discordId] as const) : email ? (['email', email] as const) : null
  if (!recipientId && app && key && !authUserId) {
    const made = await createWithKey(key[0], app, key[1], name)
    recipientId = made.recipientId
    created = made.created
  } else if (!recipientId) {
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
    if (email) await ensureIdentity(recipientId, 'email', app, email, emailIsKey)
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

/**
 * Rattache une identité d'app à la personne hub authentifiée (claim), en une seule
 * transaction (fonction SQL claim_app_identity, migration 019) : la fiche flottante
 * lui cède l'identité, l'historique et les refus de CETTE app ; en cas d'échec, rien
 * ne change. Refuse (IdentityTakenError) si l'identité est reliée à un autre compte.
 * Le jeton ne prouve que `app:appUserId` : `discordId` ne sert qu'à retrouver des
 * refus à respecter, jamais à reprendre une fiche.
 */
export async function claimAppIdentity(
  authUserId: string,
  name: string | null,
  ident: { app: string; appUserId: string; email?: string | null; discordId?: string | null }
): Promise<void> {
  const { data, error } = await schema().rpc('claim_app_identity', {
    p_auth_user_id: authUserId,
    p_app: ident.app,
    p_app_user_id: ident.appUserId,
    p_name: name,
    p_email: ident.email ?? null,
    p_discord_id: ident.discordId ?? null,
  })
  if (error) throw new Error(`claimAppIdentity: ${error.message}`)
  if (data === 'taken') throw new IdentityTakenError()
  if (data !== 'ok') throw new Error('claimAppIdentity: réponse inattendue')
}
