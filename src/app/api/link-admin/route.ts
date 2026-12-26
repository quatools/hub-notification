/**
 * Octroi de droits d'administration sur une org du hub (apps tierces, Storm…).
 *
 * Symétrique du rattachement membre (/api/link), mais pour les ADMINS :
 *  1. L'app forge un link-token `scope:'admin'` + `org_id`, signé avec SA clé API,
 *     et y redirige l'admin qu'elle vouche.
 *  2. Le hub vérifie le token (signature clé d'app + expiration + portée admin).
 *  3. Exige une session hub (OAuth Supabase). Sinon login puis retour ici.
 *  4. Vérifie que l'org existe ET appartient à l'app qui signe (anti cross-app).
 *  5. Déjà dans l'équipe : /admin directement. Sinon, écran de confirmation.
 *  6. POST « Accepter » → enregistre l'utilisateur dans l'équipe.
 */

import { NextRequest, NextResponse } from 'next/server'
import { MAX_LINK_TTL_SECONDS, verifyLinkToken } from '@/lib/notifications/link-token'
import { appLabel } from '@/lib/notifications/apps'
import { getAuthenticatedUser } from '@/lib/supabase/api-auth'
import { createServiceClient } from '@/lib/supabase/server'
import { addOrgAdmin, getDbRole, orgHasOwner } from '@/lib/auth/org-team'
import { baseUrl } from '@/lib/oauth/base-url'
import { CONSENT_TTL_SECONDS } from '@/lib/oauth/consent'
import { isSameSite } from '@/lib/same-origin'
import {
  cleanLabel, confirmPage, errorPage, isUsed, openRequest, releaseToken, sealRequest, settled, takeToken, tokenId,
} from '@/lib/confirm'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const TITLE = 'Accès administrateur impossible'
const USED = 'Ce lien a déjà servi. Relancez depuis votre application.'

interface AdminRequest {
  jti: string
  app: string
  orgId: string
}

/** L'org, si elle existe ET appartient à l'app qui signe. */
async function findOrg(orgId: string, app: string): Promise<{ id: string; name: string } | null> {
  const { data: org } = await createServiceClient()
    .schema('notifications')
    .from('organizations')
    .select('id, app, name')
    .eq('id', orgId)
    .maybeSingle()
  return org && org.app === app ? org : null
}

export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get('token')
  if (!token) return errorPage(TITLE, 'Ce lien est incomplet. Relancez depuis votre application.')

  const payload = await verifyLinkToken(token)
  if (!payload) return errorPage(TITLE, "Lien d'administration invalide ou expiré. Relancez depuis votre application.")
  if (payload.scope !== 'admin' || !payload.org_id) {
    return errorPage(TITLE, "Lien d'administration invalide (portée incorrecte).")
  }

  const base = baseUrl(request)

  // Session hub requise. Sinon, login puis retour ici.
  const user = await getAuthenticatedUser()
  if (!user) {
    const here = `${request.nextUrl.pathname}${request.nextUrl.search}`
    const loginUrl = new URL('/login', base)
    loginUrl.searchParams.set('next', here)
    return NextResponse.redirect(loginUrl)
  }

  const org = await findOrg(payload.org_id, payload.app)
  if (!org) return errorPage(TITLE, 'Organisation inconnue pour cette application.', 404)

  if (await getDbRole(user.id, org.id)) return NextResponse.redirect(new URL(`/admin?org=${org.id}`, base))

  const jti = tokenId(token)
  if (isUsed(jti)) return errorPage(TITLE, USED)

  const role = (await orgHasOwner(org.id)) ? 'Administrateur' : 'Propriétaire'
  return confirmPage({
    title: 'Administrer cette organisation ?',
    facts: [
      ['Organisation', cleanLabel(org.name, org.id)],
      ['Application', await appLabel(payload.app)],
      ['Votre rôle', role],
      ['Votre compte', user.email || user.id],
    ],
    effects: [
      'vous gérez les canaux, les messages et les envois de cette organisation ;',
      "les autres membres de l'équipe voient votre nom et votre adresse e-mail.",
    ],
    action: '/api/link-admin',
    sealed: await sealRequest<AdminRequest>('link-admin', user.id, { jti, app: payload.app, orgId: org.id }),
    confirmLabel: 'Accepter',
  })
}

export async function POST(request: NextRequest) {
  if (!isSameSite(request)) return errorPage(TITLE, "Demande refusée : elle ne vient pas de l'écran de confirmation.", 403)
  const form = await request.formData().catch(() => null)
  const user = await getAuthenticatedUser()
  if (!user) return errorPage(TITLE, 'Session terminée. Reconnectez-vous, puis relancez depuis votre application.', 401)

  const req = await openRequest<AdminRequest>('link-admin', user.id, form?.get('demande'))
  if (!req) return errorPage(TITLE, 'Demande expirée ou invalide. Relancez depuis votre application.')

  const base = baseUrl(request)
  if (form?.get('decision') !== 'confirmer') return NextResponse.redirect(new URL('/admin', base), 303)
  if (!(await findOrg(req.orgId, req.app))) return errorPage(TITLE, 'Organisation inconnue pour cette application.', 404)
  if (!takeToken(req.jti, MAX_LINK_TTL_SECONDS + CONSENT_TTL_SECONDS)) {
    // Double clic : le premier envoi est en cours ou vient de finir.
    const done = await settled(async () => !!(await getDbRole(user.id, req.orgId)))
    return done ? NextResponse.redirect(new URL(`/admin?org=${req.orgId}`, base), 303) : errorPage(TITLE, USED)
  }

  // Premier admin de la structure → owner ; les suivants → admin.
  // (addOrgAdmin ne rétrograde jamais un membre existant.)
  try {
    const role = (await orgHasOwner(req.orgId)) ? 'admin' : 'owner'
    await addOrgAdmin(req.orgId, user.id, role)
  } catch (e) {
    releaseToken(req.jti)
    console.error('[link-admin]', e)
    return errorPage(TITLE, "Erreur lors de l'attribution des droits. Réessayez.", 500)
  }

  return NextResponse.redirect(new URL(`/admin?org=${req.orgId}`, base), 303)
}
