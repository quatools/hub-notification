import { NextRequest, NextResponse } from 'next/server'
import { validateApiKey } from '@/lib/auth/api-key'
import { checkAppSendGate, incrementAppSendCount } from '@/lib/notifications/app-limits'
import { createServiceClient } from '@/lib/supabase/server'
import { resolveRoutes, type RouteResult } from '@/lib/notifications/routing'
import { renderTemplate } from '@/lib/notifications/templates'
import { getSenderIdentity } from '@/lib/notifications/sender'
import { resolveRecipient } from '@/lib/notifications/recipients'
import { choicesByEmail, emailOnlyToRespect, fichesToRespect, movedTo, mutedFiches, refusalsOf } from '@/lib/notifications/refusals'
import { PERSONAL_ERROR } from '@/lib/notifications/log-privacy'
import { mintUnsubToken } from '@/lib/notifications/unsubscribe-token'
import { getDispatcher } from '@/lib/dispatchers'
import { baseUrl } from '@/lib/oauth/base-url'
import type { EmitRequest, EmitResponse, NotificationEvent } from '@/lib/types/notifications'

export async function POST(request: NextRequest) {
  // 1. Auth par API key
  const auth = await validateApiKey(request)
  if (!auth.valid) {
    return NextResponse.json({ error: 'API key invalide' }, { status: 401 })
  }

  // 1b. Garde-fou self-service : une app en base bloquée ou ayant atteint son
  // plafond d'essai ne peut plus émettre (les clés env ne sont pas concernées).
  if (auth.appId) {
    const gate = await checkAppSendGate(auth.appId)
    if (!gate.allowed) {
      return NextResponse.json({ error: gate.reason }, { status: 403 })
    }
  }

  // 2. Parser le body
  let body: EmitRequest
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Body JSON invalide' }, { status: 400 })
  }

  // 3. Validation
  if (!body.event || typeof body.event !== 'string') {
    return NextResponse.json({ error: 'Champ "event" requis (slug)' }, { status: 400 })
  }
  if (!body.org_id || typeof body.org_id !== 'string') {
    return NextResponse.json({ error: 'Champ "org_id" requis' }, { status: 400 })
  }
  if (!body.payload || typeof body.payload !== 'object') {
    return NextResponse.json({ error: 'Champ "payload" requis (object)' }, { status: 400 })
  }
  // Validation/bornes (L4) : éviter l'amplification et les entrées malformées.
  if (body.recipients !== undefined && (!Array.isArray(body.recipients) || body.recipients.length > 500)) {
    return NextResponse.json({ error: '"recipients" doit être un tableau (max 500)' }, { status: 400 })
  }
  if (body.target_users !== undefined && (!Array.isArray(body.target_users) || body.target_users.length > 500)) {
    return NextResponse.json({ error: '"target_users" doit être un tableau (max 500)' }, { status: 400 })
  }

  const supabase = createServiceClient()

  // 4. Résolution de l'événement
  const { data: event, error: eventError } = await supabase
    .schema('notifications')
    .from('events')
    .select('*')
    .eq('slug', body.event)
    .eq('is_active', true)
    .is('deprecated_at', null)
    .single()

  if (eventError || !event) {
    return NextResponse.json(
      { error: `Événement inconnu ou inactif: "${body.event}"` },
      { status: 404 }
    )
  }

  const notifEvent = event as NotificationEvent

  // Sécurité (M1) : une clé API ne peut émettre que les événements de SON app.
  if (notifEvent.app && auth.app && notifEvent.app !== auth.app) {
    return NextResponse.json(
      { error: `Événement "${body.event}" hors du périmètre de cette clé.` },
      { status: 403 }
    )
  }

  // 4b. Résoudre les destinataires fournis par l'event (CDC v2) en fiches
  // canoniques. C'est ce qui rend les notifications rattachables au compte hub
  // du membre ET ce qui permet de livrer "au membre concerné" sur SON identité.
  // Aucun envoi ici : on ne fait que résoudre/rattacher.
  interface ResolvedMember {
    recipientId: string
    appUserId: string | null
    discordId: string | null
    email: string | null
    name: string | null
  }
  const members: ResolvedMember[] = []
  if (Array.isArray(body.recipients)) {
    const settled = await Promise.allSettled(
      body.recipients.map(async (r) => {
        const res = await resolveRecipient({
          app: auth.app,
          appUserId: r.app_user_id,
          email: r.email,
          discordId: r.discord_id,
          name: r.name,
        })
        return {
          recipientId: res.recipientId,
          appUserId: r.app_user_id ?? null,
          discordId: r.discord_id ?? null,
          email: r.email ?? null,
          name: r.name ?? null,
        } satisfies ResolvedMember
      })
    )
    for (const s of settled) if (s.status === 'fulfilled') members.push(s.value)
  }

  // 4c. Canaux perso de réception (REROUTE = remplacement) : si un membre rattaché
  // a ajouté ses propres canaux, ses notifs « au membre concerné » partent dessus
  // AU LIEU de l'identité fournie par l'event. Seuls les membres liés (auth_user_id)
  // en ont. (Décision produit : remplacer, pas dédoubler.)
  const personalByRecipient = new Map<
    string,
    { id: string; type: string; config: Record<string, unknown> }[]
  >()
  for (const m of members) {
    const { data: rec } = await supabase
      .schema('notifications')
      .from('recipients')
      .select('auth_user_id')
      .eq('id', m.recipientId)
      .maybeSingle()
    const authId = (rec as { auth_user_id?: string | null } | null)?.auth_user_id
    if (!authId) continue
    const { data: chans } = await supabase
      .schema('notifications')
      .from('channels')
      .select('id, type, config')
      .eq('user_id', authId)
      .is('org_id', null)
      .eq('is_active', true)
    if (chans && chans.length > 0) {
      personalByRecipient.set(
        m.recipientId,
        chans as { id: string; type: string; config: Record<string, unknown> }[]
      )
    }
  }

  // 4d. Préférences membre (Phase 3) : « ne pas déranger », compte par défaut,
  // et préférence par événement (activation + compte de réception choisi).
  // Backward-compatible : sans ligne de préférence, le comportement est inchangé.
  const recipientMeta = new Map<string, { dnd: boolean; defaultChannelId: string | null }>()
  const eventPrefByRecipient = new Map<string, { isEnabled: boolean; channelId: string | null }>()
  if (members.length > 0) {
    const memberIds = members.map((m) => m.recipientId)
    const { data: recRows } = await supabase
      .schema('notifications')
      .from('recipients')
      .select('id, dnd_enabled, default_channel_id')
      .in('id', memberIds)
    for (const r of (recRows || []) as { id: string; dnd_enabled: boolean; default_channel_id: string | null }[]) {
      recipientMeta.set(r.id, { dnd: !!r.dnd_enabled, defaultChannelId: r.default_channel_id })
    }
    const { data: prefRows } = await supabase
      .schema('notifications')
      .from('recipient_event_prefs')
      .select('recipient_id, is_enabled, channel_id')
      .eq('event_id', notifEvent.id)
      .in('recipient_id', memberIds)
    for (const p of (prefRows || []) as { recipient_id: string; is_enabled: boolean; channel_id: string | null }[]) {
      eventPrefByRecipient.set(p.recipient_id, { isEnabled: p.is_enabled, channelId: p.channel_id })
    }
  }

  // 5. Résoudre les routes via les workflows
  const routes = await resolveRoutes(notifEvent, body.org_id, body.target_users)

  if (routes.length === 0) {
    return NextResponse.json({
      dispatched: 0,
      channels: [],
      execution_ids: [],
    } satisfies EmitResponse)
  }

  // 6. Identité d'expéditeur de l'org (marque blanche)
  const sender = await getSenderIdentity(body.org_id)

  // 7. Construire les "jobs" de livraison.
  // Canal "membre concerné" (config.recipient === 'member') : une livraison par
  // destinataire fourni par l'event, adressée à SON identité (Discord/email) et
  // rattachée à SA fiche → la personne peut ensuite refuser/rerouter.
  // Sinon (webhook d'org, email/DM à adresse fixe) : comportement inchangé,
  // destinataire = créateur du workflow (admin).
  interface DeliveryJob {
    route: RouteResult
    recipientId: string | null
    userId: string
    dispatchConfig: Record<string, unknown>
    isMember: boolean
    /** Destinataire connu par son seul email : le refus suit l'adresse. */
    onlyEmail?: string
    /** Livré sur un compte choisi par le membre : adresse jamais montrée à l'app. */
    isPersonal?: boolean
    skipReason?: string
  }

  const jobs: DeliveryJob[] = []
  for (const route of routes) {
    const config = route.channel_config || {}
    const memberAddressed = config.recipient === 'member'

    if (memberAddressed) {
      if (members.length > 0) {
        for (const m of members) {
          const meta = recipientMeta.get(m.recipientId)
          // « Ne pas déranger » : la personne a coupé toutes ses notifications.
          if (meta?.dnd) continue
          const pref = eventPrefByRecipient.get(m.recipientId)
          // Désactivé pour cet événement par le membre.
          if (pref && pref.isEnabled === false) continue
          // Compte de réception choisi : préférence d'événement, sinon compte par défaut.
          const chosenChannelId = pref?.channelId ?? meta?.defaultChannelId ?? null

          // Reroute (remplacement) : le membre a ses propres canaux → on y livre
          // AU LIEU de l'identité fournie par l'event. Si un compte précis est
          // choisi (préférence/défaut), on ne livre QUE sur celui-ci.
          const personal = personalByRecipient.get(m.recipientId)
          if (personal && personal.length > 0) {
            let targets = personal
            if (chosenChannelId) {
              const picked = personal.find((p) => p.id === chosenChannelId)
              if (picked) targets = [picked]
            }
            for (const pc of targets) {
              const pcConfig = (pc.config || {}) as Record<string, unknown>
              jobs.push({
                route: { ...route, channel_id: pc.id, channel_type: pc.type, channel_config: pcConfig },
                recipientId: m.recipientId,
                userId: m.appUserId || m.recipientId,
                dispatchConfig: pcConfig,
                isMember: true,
                isPersonal: true,
                skipReason:
                  pc.type === 'email' && !pcConfig.email ? 'Canal perso email sans adresse' : undefined,
              })
            }
            continue
          }

          // Défaut : livraison sur l'identité fournie par l'event.
          let dispatchConfig: Record<string, unknown> = config
          let skipReason: string | undefined
          if (route.channel_type === 'discord_dm') {
            if (m.discordId) dispatchConfig = { ...config, discord_user_id: m.discordId }
            else skipReason = 'Aucun compte Discord pour ce membre'
          } else if (route.channel_type === 'email') {
            if (m.email) dispatchConfig = { ...config, email: m.email }
            else skipReason = 'Aucun email pour ce membre'
          }
          jobs.push({
            route,
            recipientId: m.recipientId,
            userId: m.appUserId || m.recipientId,
            dispatchConfig,
            isMember: true,
            onlyEmail: m.appUserId || m.discordId ? undefined : m.email?.trim().toLowerCase(),
            skipReason,
          })
        }
      } else {
        // Canal "membre concerné" mais l'event n'a fourni AUCUN destinataire.
        // On NE retombe JAMAIS sur l'admin / le créateur du workflow : le hub
        // n'invente pas de destination. Échec explicite pour que l'app corrige
        // (il manque le descripteur recipients dans son emit).
        jobs.push({
          route,
          recipientId: null,
          userId: route.user_id,
          dispatchConfig: config,
          isMember: true,
          skipReason:
            "Canal « membre concerné » mais l'événement n'a fourni aucun destinataire (recipients). Aucun envoi.",
        })
      }
    } else {
      // Route d'org / admin (webhook, email/DM à adresse fixe) : inchangé.
      let recipientId: string | null = null
      try {
        recipientId = (await resolveRecipient({ authUserId: route.user_id })).recipientId
      } catch {
        recipientId = null
      }
      jobs.push({ route, recipientId, userId: route.user_id, dispatchConfig: config, isMember: false })
    }
  }

  // 7b. Opt-out par destinataire : la personne peut refuser une notif qui LUI
  // est adressée (jobs membre uniquement ; un webhook d'org reste une diffusion).
  const memberRecipientIds = Array.from(
    new Set(jobs.filter((j) => j.isMember && j.recipientId).map((j) => j.recipientId as string))
  )
  const workflowIds = Array.from(new Set(routes.map((r) => r.workflow_id)))
  const onlyEmails = jobs.map((j) => j.onlyEmail).filter((e): e is string => !!e)
  let optoutSet: Set<string> // `${recipientId}:${workflowId}` ou `${email}:${workflowId}`
  let muted: Set<string> // fiches, ou adresses
  /** Autres fiches dont les refus valent pour ce membre (anciennes, ou déplacées). */
  const alsoOf = new Map<string, string[]>()
  try {
    const older = await fichesToRespect(auth.app!, members)
    for (const [id, more] of await emailOnlyToRespect(auth.app!, members)) {
      older.set(id, [...(older.get(id) || []), ...more])
    }
    const ids = Array.from(new Set([...memberRecipientIds, ...Array.from(older.values()).flat()]))
    optoutSet = await refusalsOf(ids, workflowIds)
    muted = await mutedFiches(ids, notifEvent.id)
    // Lu APRÈS les refus : un rattachement en cours a pu les déplacer entre-temps.
    const moved = await movedTo(auth.app!, memberRecipientIds)
    const targets = Array.from(moved.values()).flat()
    for (const k of await refusalsOf(targets, workflowIds)) optoutSet.add(k)
    for (const k of await mutedFiches(targets, notifEvent.id)) muted.add(k)
    const byEmail = await choicesByEmail(auth.app!, onlyEmails, workflowIds, notifEvent.id)
    for (const k of byEmail.refused) optoutSet.add(k)
    for (const k of byEmail.muted) muted.add(k)
    for (const id of memberRecipientIds) alsoOf.set(id, [...(older.get(id) || []), ...(moved.get(id) || [])])
  } catch (e) {
    // Sans la liste des refus, on n'envoie rien.
    console.error('[emit]', e)
    return NextResponse.json({ error: 'Désabonnements illisibles, aucun envoi. Réessayez.' }, { status: 503 })
  }

  // 8. Créer les exécutions (rapide) PUIS répondre, et dispatcher en arrière-plan.
  // Le dispatch (SMTP/Discord) peut être lent ; faire attendre l'appelant ferait
  // expirer son fetch (timeout). Le hub étant un serveur Node persistant, les
  // promesses de dispatch continuent de tourner après la réponse HTTP.
  const executionIds: string[] = []
  const channelTypes = new Set<string>()
  const toDispatch: { executionId: string; job: DeliveryJob }[] = []

  for (const job of jobs) {
    const { route } = job

    // Refus du membre → on n'envoie pas (et on ne crée pas d'exécution).
    if (
      job.isMember &&
      ((job.recipientId &&
        [job.recipientId, ...(alsoOf.get(job.recipientId) || [])].some(
          (id) => muted.has(id) || optoutSet.has(`${id}:${route.workflow_id}`)
        )) ||
        (job.onlyEmail && (muted.has(job.onlyEmail) || optoutSet.has(`${job.onlyEmail}:${route.workflow_id}`))))
    ) {
      continue
    }

    // Adresse de livraison résolue (pour l'historique membre : « envoyé à … »).
    // Webhook = salon d'org → pas de compte perso. Compte choisi par le membre :
    // l'adresse n'est pas inscrite, le membre la retrouve via son canal.
    let destination: string | null = null
    if (job.isPersonal) destination = null
    else if (route.channel_type === 'email') destination = (job.dispatchConfig.email as string) || null
    else if (route.channel_type === 'discord_dm') destination = (job.dispatchConfig.discord_user_id as string) || null

    // Contenu rendu (pour l'aperçu « message exact reçu » dans l'historique).
    const renderedContent = route.step
      ? {
          subject: route.step.subject ? renderTemplate(route.step.subject, body.payload) : null,
          body: route.step.body ? renderTemplate(route.step.body, body.payload) : '',
          format: route.step.format || 'text',
          channel_type: route.channel_type,
        }
      : null

    // Créer l'exécution (status pending)
    const { data: execution, error: execError } = await supabase
      .schema('notifications')
      .from('workflow_executions')
      .insert({
        workflow_id: route.workflow_id,
        event_slug: body.event,
        channel_id: route.channel_id,
        user_id: job.userId,
        recipient_id: job.recipientId,
        org_id: body.org_id,
        status: 'pending',
        payload: body.payload,
        destination,
        rendered_content: renderedContent,
      })
      .select('id')
      .single()

    if (execError || !execution) {
      console.error('Erreur création execution:', execError)
      continue
    }

    executionIds.push(execution.id)
    channelTypes.add(route.channel_type)
    toDispatch.push({ executionId: execution.id, job })
  }

  // Comptabiliser les envois réels (hors échecs « pas d'identité ») pour le
  // plafond d'essai des apps self-service.
  if (auth.appId) {
    const realSends = toDispatch.filter((d) => !d.job.skipReason).length
    void incrementAppSendCount(auth.appId, realSends)
  }

  // Envoi effectif (en arrière-plan, NON attendu).
  const base = baseUrl(request)
  const runDispatch = async ({ executionId, job }: { executionId: string; job: DeliveryJob }) => {
    const { route } = job
    const execs = () => supabase.schema('notifications').from('workflow_executions')
    try {
      // Destinataire membre sans identité utilisable → échec propre.
      if (job.skipReason) {
        await execs().update({ status: 'failed', error_message: job.skipReason }).eq('id', executionId)
        return
      }
      const dispatcher = getDispatcher(route.channel_type)
      if (!dispatcher) {
        await execs()
          .update({ status: 'failed', error_message: `Dispatcher non trouvé pour le type: ${route.channel_type}` })
          .eq('id', executionId)
        return
      }
      // Lien de désabonnement 1-clic pour les canaux email (List-Unsubscribe).
      let unsubUrl: string | undefined
      if (route.channel_type === 'email' && job.recipientId) {
        const token = mintUnsubToken({ r: job.recipientId, w: route.workflow_id })
        unsubUrl = `${base}/api/unsubscribe?token=${encodeURIComponent(token)}`
      }

      const result = await dispatcher({
        config: job.dispatchConfig,
        event: notifEvent,
        payload: body.payload,
        step: route.step,
        sender,
        unsubUrl,
      })
      await execs()
        .update({
          status: result.success ? 'sent' : 'failed',
          error_message: result.error ? (job.isPersonal ? PERSONAL_ERROR : result.error) : null,
          sent_at: result.success ? new Date().toISOString() : null,
          attempts: 1,
        })
        .eq('id', executionId)
    } catch (e) {
      await execs()
        .update({
          status: 'failed',
          error_message: job.isPersonal
            ? PERSONAL_ERROR
            : e instanceof Error ? e.message : 'Erreur dispatch inconnue',
          attempts: 1,
        })
        .eq('id', executionId)
    }
  }

  // Pas de await : la réponse part immédiatement, le dispatch se termine après.
  void Promise.allSettled(toDispatch.map(runDispatch))

  const response: EmitResponse = {
    dispatched: executionIds.length,
    channels: Array.from(channelTypes),
    execution_ids: executionIds,
  }

  return NextResponse.json(response)
}
