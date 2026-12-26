/**
 * Rattachement d'une identité d'app au compte hub (CDC v2).
 *
 * Flux : l'app (BAAS…) redirige le membre vers /api/link?token=‹signé›.
 *  1. Vérifie le token (signature clé de l'app + expiration) → preuve que l'app
 *     authentifiée vouche ce membre.
 *  2. Exige une session hub (OAuth Supabase) → confirme QUI réclame. Sinon login.
 *  3. Déjà rattaché : /preferences directement. Sinon, écran de confirmation.
 *  4. POST « Relier » → claimAppIdentity : rattache l'identité et reprend ce que
 *     la fiche flottante tient de cette app.
 */

import { NextRequest, NextResponse } from 'next/server'
import { MAX_LINK_TTL_SECONDS, verifyLinkToken } from '@/lib/notifications/link-token'
import { IdentityTakenError, appIdentityState, claimAppIdentity } from '@/lib/notifications/recipients'
import { appLabel } from '@/lib/notifications/apps'
import { getAuthenticatedUser } from '@/lib/supabase/api-auth'
import { baseUrl } from '@/lib/oauth/base-url'
import { CONSENT_TTL_SECONDS } from '@/lib/oauth/consent'
import { isSameSite } from '@/lib/same-origin'
import {
  cleanLabel, confirmPage, errorPage, isUsed, openRequest, releaseToken, sealRequest, settled, takeToken, tokenId,
} from '@/lib/confirm'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const TITLE = 'Rattachement impossible'
const TAKEN =
  "Ce profil est déjà relié à un autre compte du hub. Connectez-vous avec ce compte pour gérer ces notifications, ou contactez l'application."
const USED = 'Ce lien a déjà servi. Relancez depuis votre application.'

interface LinkRequest {
  jti: string
  app: string
  appUserId: string
  email: string | null
  discordId: string | null
  name: string | null
}

export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get('token')
  if (!token) return errorPage(TITLE, 'Ce lien est incomplet. Relancez depuis votre application.')

  const payload = await verifyLinkToken(token)
  if (!payload) return errorPage(TITLE, 'Lien de rattachement invalide ou expiré. Relancez depuis votre application.')

  const base = baseUrl(request)

  // Session hub requise (OAuth Supabase). Sinon, login puis retour ici.
  const user = await getAuthenticatedUser()
  if (!user) {
    const here = `${request.nextUrl.pathname}${request.nextUrl.search}`
    const loginUrl = new URL('/login', base)
    loginUrl.searchParams.set('next', here)
    return NextResponse.redirect(loginUrl)
  }

  const state = await appIdentityState(user.id, payload.app, payload.app_user_id)
  if (state === 'mine') return NextResponse.redirect(new URL('/preferences?linked=1', base))
  if (state === 'taken') return errorPage(TITLE, TAKEN, 409)

  const jti = tokenId(token)
  if (isUsed(jti)) return errorPage(TITLE, USED)

  const sealed = await sealRequest<LinkRequest>('link', user.id, {
    jti,
    app: payload.app,
    appUserId: payload.app_user_id,
    email: typeof payload.email === 'string' ? payload.email : null,
    discordId: payload.discord_id ? String(payload.discord_id) : null,
    name: typeof payload.name === 'string' ? payload.name : null,
  })
  const profile = cleanLabel(payload.name || payload.email, payload.app_user_id.slice(0, 80))
  return confirmPage({
    title: 'Relier vos notifications ?',
    facts: [
      ['Application', await appLabel(payload.app)],
      ['Votre profil dans cette application', profile],
      ['Votre compte', user.email || user.id],
    ],
    effects: [
      'les notifications de cette application rejoignent votre historique ;',
      "ses messages suivent vos réglages. L'application ne voit pas l'adresse e-mail ou le Discord que vous avez choisi.",
    ],
    action: '/api/link',
    sealed,
    confirmLabel: 'Relier',
  })
}

export async function POST(request: NextRequest) {
  if (!isSameSite(request)) return errorPage(TITLE, "Demande refusée : elle ne vient pas de l'écran de confirmation.", 403)
  const form = await request.formData().catch(() => null)
  const user = await getAuthenticatedUser()
  if (!user) return errorPage(TITLE, 'Session terminée. Reconnectez-vous, puis relancez depuis votre application.', 401)

  const req = await openRequest<LinkRequest>('link', user.id, form?.get('demande'))
  if (!req) return errorPage(TITLE, 'Demande expirée ou invalide. Relancez depuis votre application.')

  const base = baseUrl(request)
  if (form?.get('decision') !== 'confirmer') return NextResponse.redirect(new URL('/preferences', base), 303)
  if (!takeToken(req.jti, MAX_LINK_TTL_SECONDS + CONSENT_TTL_SECONDS)) {
    // Double clic : le premier envoi est en cours ou vient de finir.
    const done = await settled(async () => (await appIdentityState(user.id, req.app, req.appUserId)) === 'mine')
    return done ? NextResponse.redirect(new URL('/preferences?linked=1', base), 303) : errorPage(TITLE, USED)
  }

  try {
    await claimAppIdentity(user.id, req.name, { app: req.app, appUserId: req.appUserId, email: req.email, discordId: req.discordId })
  } catch (e) {
    if (e instanceof IdentityTakenError) return errorPage(TITLE, TAKEN, 409)
    releaseToken(req.jti)
    console.error('[link]', e)
    return errorPage(TITLE, 'Erreur lors du rattachement. Réessayez.', 500)
  }

  // Rattaché → espace préférences
  return NextResponse.redirect(new URL('/preferences?linked=1', base), 303)
}
