/**
 * Authorization endpoint (OAuth 2.1, code + PKCE) du MCP hub notification.
 *
 * Flux : claude.ai ouvre cette URL dans le navigateur.
 *  1. Valide la requête (response_type=code, PKCE S256, client/redirect_uri, resource->orgId).
 *  2. Exige une session Supabase (login Discord) ; sinon redirige vers /login?next=...
 *  3. Vérifie que l'utilisateur est admin actif de l'org (club_admins du BAAS).
 *  4. Affiche la demande : application, destination, organisation. Rien n'est émis à ce stade.
 *  5. POST « Autoriser » : émet un code (usage unique, 120s) lié au PKCE/redirect_uri/user/org/resource.
 *     POST « Refuser » : renvoie access_denied à l'application.
 *
 * Les tables oauth_* (public) sont partagées avec le BAAS (même base Supabase) ;
 * la colonne club_id porte notre org_id (même valeur).
 */

import { NextRequest, NextResponse } from 'next/server'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { randomToken } from '@/lib/oauth/jwt'
import { getOrgsByIds, isOrgAdmin } from '@/lib/auth/orgs'
import { baseUrl, mcpResource } from '@/lib/oauth/base-url'
import {
  PAGE_HEADERS,
  consentPage,
  isAllowedRedirectUri,
  openConsent,
  sealConsent,
} from '@/lib/oauth/consent'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function htmlError(message: string, status = 400) {
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Connexion MCP</title>
  <style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#1f2937}
  .card{border:1px solid #e5e7eb;border-radius:12px;padding:2rem;background:#fff}h1{font-size:1.25rem}</style></head>
  <body><div class="card"><h1>⛔ Connexion impossible</h1><p>${message}</p></div></body></html>`
  return new NextResponse(html, { status, headers: PAGE_HEADERS })
}

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams
  const responseType = sp.get('response_type')
  const clientId = sp.get('client_id')
  const redirectUri = sp.get('redirect_uri')
  const codeChallenge = sp.get('code_challenge')
  const codeChallengeMethod = sp.get('code_challenge_method')
  const state = sp.get('state')
  const resource = sp.get('resource')
  const scope = sp.get('scope') || 'mcp'

  const base = baseUrl(request)

  // 1. Validation de base
  if (responseType !== 'code') {
    return htmlError("Paramètre response_type invalide (attendu 'code').")
  }
  if (!codeChallenge || codeChallengeMethod !== 'S256') {
    return htmlError('PKCE requis (code_challenge avec method S256).')
  }
  if (!clientId || !redirectUri) {
    return htmlError('client_id et redirect_uri sont requis.')
  }

  const supabaseAdmin = createServiceClient()

  // Vérifier le client + redirect_uri exact
  const { data: client } = await supabaseAdmin
    .from('oauth_clients')
    .select('client_id, client_name, redirect_uris')
    .eq('client_id', clientId)
    .maybeSingle()

  if (!client) {
    return htmlError('Client OAuth inconnu. Reconnectez le connecteur depuis claude.ai.')
  }
  if (
    !Array.isArray(client.redirect_uris) ||
    !client.redirect_uris.includes(redirectUri) ||
    !isAllowedRedirectUri(redirectUri)
  ) {
    return htmlError('redirect_uri non autorisée pour ce client.')
  }

  // Déterminer l'organisation ciblée à partir du paramètre resource
  if (!resource) {
    return htmlError("Paramètre resource manquant (URL du serveur MCP de l'organisation).")
  }
  const expectedPrefix = `${base}/api/mcp/`
  let orgId = ''
  if (resource.startsWith(expectedPrefix)) {
    orgId = resource.slice(expectedPrefix.length).split(/[/?#]/)[0]
  }
  if (!UUID_RE.test(orgId)) {
    return htmlError("Paramètre resource invalide (URL d'organisation non reconnue).")
  }

  // 2. Session Supabase (login Discord)
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) {
    // Reprendre l'autorisation après login
    const authorizeUrl = `${request.nextUrl.pathname}${request.nextUrl.search}`
    const loginUrl = new URL('/login', base)
    loginUrl.searchParams.set('next', authorizeUrl)
    return NextResponse.redirect(loginUrl)
  }

  // 3. L'utilisateur est-il admin de cette org ? (club_admins BAAS ∪ org_admins hub)
  if (!(await isOrgAdmin(user.id, orgId))) {
    return htmlError(
      "Vous n'êtes pas administrateur de cette organisation. Demandez à un administrateur de vous inviter, puis réessayez.",
      403
    )
  }

  // 4. Demander l'accord. Aucun code n'est émis par un simple lien ouvert.
  const [org] = await getOrgsByIds([orgId])
  const sealed = await sealConsent(user.id, {
    clientId,
    redirectUri,
    codeChallenge,
    orgId,
    resource: mcpResource(base, orgId),
    scope,
    state,
  })
  return new NextResponse(
    consentPage({
      clientName: client.client_name,
      redirectUri,
      orgName: org?.club_name || orgId,
      account: user.email || user.id,
      sealed,
    }),
    { headers: PAGE_HEADERS }
  )
}

/** Le formulaire doit venir de notre propre page. */
function isSameSite(request: NextRequest): boolean {
  const origin = request.headers.get('origin')
  if (!origin) return false
  try {
    return new URL(origin).host === new URL(baseUrl(request)).host
  } catch {
    return false
  }
}

export async function POST(request: NextRequest) {
  if (!isSameSite(request)) {
    return htmlError("Demande refusée : elle ne vient pas de l'écran d'autorisation.", 403)
  }

  const form = await request.formData().catch(() => null)
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return htmlError('Session terminée. Reconnectez-vous, puis recommencez depuis votre application.', 401)
  }

  const sealed = form?.get('consent')
  const req = typeof sealed === 'string' ? await openConsent(sealed, user.id) : null
  if (!req) {
    return htmlError('Demande expirée ou invalide. Recommencez depuis votre application.')
  }

  const redirect = new URL(req.redirectUri)
  if (req.state) redirect.searchParams.set('state', req.state)

  if (form?.get('decision') !== 'autoriser') {
    redirect.searchParams.set('error', 'access_denied')
    return NextResponse.redirect(redirect, 303)
  }

  // Les droits ont pu changer depuis l'affichage.
  if (!(await isOrgAdmin(user.id, req.orgId))) {
    return htmlError("Vous n'êtes plus administrateur de cette organisation.", 403)
  }

  // 5. Émettre un code d'autorisation (usage unique, 120s)
  const code = randomToken(32)
  const { error: insErr } = await createServiceClient().from('oauth_auth_codes').insert({
    code,
    client_id: req.clientId,
    redirect_uri: req.redirectUri,
    code_challenge: req.codeChallenge,
    code_challenge_method: 'S256',
    user_id: user.id,
    club_id: req.orgId,
    resource: req.resource,
    scope: req.scope,
    expires_at: new Date(Date.now() + 120 * 1000).toISOString(),
  })
  if (insErr) {
    console.error('[oauth/authorize]', insErr.message)
    return htmlError("Erreur serveur lors de l'autorisation. Réessayez.", 500)
  }

  redirect.searchParams.set('code', code)
  return NextResponse.redirect(redirect, 303)
}
