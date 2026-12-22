/**
 * Accepte une invitation d'équipe : /api/team-invite?token=‹signé hub›.
 * Vérifie le jeton (signé par le hub), exige une session, affiche l'invitation,
 * puis (POST « Rejoindre ») donne la place réservée à la personne connectée. Une
 * invitation sert une seule fois. Un membre existant garde son rôle.
 */
import { NextRequest, NextResponse } from 'next/server'
import { verifyInviteToken, type InviteTokenPayload } from '@/lib/notifications/invite-token'
import { getAuthenticatedUser } from '@/lib/supabase/api-auth'
import { acceptInvite, getDbRole, isInviteOpen } from '@/lib/auth/org-team'
import { getOrgsByIds } from '@/lib/auth/orgs'
import { baseUrl } from '@/lib/oauth/base-url'
import { isSameSite } from '@/lib/same-origin'
import { cleanLabel, confirmPage, errorPage, openRequest, sealRequest } from '@/lib/confirm'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const TITLE = 'Invitation impossible'
const CLOSED = 'Cette invitation a déjà servi ou a été annulée. Demandez un nouveau lien au propriétaire.'

export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get('token')
  if (!token) return errorPage(TITLE, 'Ce lien est incomplet. Demandez un nouveau lien au propriétaire.')

  const payload = verifyInviteToken(token)
  if (!payload) return errorPage(TITLE, 'Invitation invalide ou expirée. Demandez un nouveau lien au propriétaire.')

  const base = baseUrl(request)
  const user = await getAuthenticatedUser()
  if (!user) {
    const here = `${request.nextUrl.pathname}${request.nextUrl.search}`
    const loginUrl = new URL('/login', base)
    loginUrl.searchParams.set('next', here)
    return NextResponse.redirect(loginUrl)
  }

  if (await getDbRole(user.id, payload.org_id)) {
    return NextResponse.redirect(new URL(`/admin?org=${payload.org_id}`, base))
  }
  if (!(await isInviteOpen(payload))) return errorPage(TITLE, CLOSED, 410)

  const [org] = await getOrgsByIds([payload.org_id])
  return confirmPage({
    title: "Rejoindre l'équipe ?",
    facts: [
      ['Structure', cleanLabel(org?.club_name, payload.org_id)],
      ['Votre rôle', payload.role === 'owner' ? 'Propriétaire' : 'Administrateur'],
      ['Votre compte', user.email || user.id],
    ],
    effects: [
      'vous gérez les canaux, les messages et les envois de cette structure ;',
      "les autres membres de l'équipe voient votre nom et votre adresse e-mail.",
    ],
    action: '/api/team-invite',
    sealed: await sealRequest<InviteTokenPayload>('team-invite', user.id, payload),
    confirmLabel: 'Rejoindre',
  })
}

export async function POST(request: NextRequest) {
  if (!isSameSite(request)) return errorPage(TITLE, "Demande refusée : elle ne vient pas de l'écran de confirmation.", 403)
  const form = await request.formData().catch(() => null)
  const user = await getAuthenticatedUser()
  if (!user) return errorPage(TITLE, "Session terminée. Reconnectez-vous, puis rouvrez le lien d'invitation.", 401)

  const req = await openRequest<InviteTokenPayload>('team-invite', user.id, form?.get('demande'))
  if (!req) return errorPage(TITLE, "Demande expirée ou invalide. Rouvrez le lien d'invitation.")

  const base = baseUrl(request)
  if (form?.get('decision') !== 'confirmer') return NextResponse.redirect(new URL('/', base), 303)
  const inTeam = async () => !!(await getDbRole(user.id, req.org_id))
  // Relu après un refus : au double clic, le premier envoi a déjà ouvert l'accès.
  if (!(await inTeam()) && !(await acceptInvite(req, user.id)) && !(await inTeam())) {
    return errorPage(TITLE, CLOSED, 410)
  }
  return NextResponse.redirect(new URL(`/admin?org=${req.org_id}`, base), 303)
}
