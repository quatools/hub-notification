/**
 * Accord explicite avant d'émettre un code d'autorisation.
 *
 * L'enregistrement d'une application est ouvert (RFC 7591) : une application
 * inconnue ne doit donc jamais obtenir d'accès sur la seule session de l'admin.
 * La demande affichée est scellée (JWT court, lié à la personne connectée) : le
 * formulaire renvoie exactement ce que la personne a vu, et un autre site ne peut
 * ni lire ni fabriquer ce sceau (protection CSRF, sans table supplémentaire).
 */

import { SignJWT, jwtVerify } from 'jose'
import { getKey } from '@/lib/oauth/jwt'

const AUDIENCE = 'oauth-consent'
export const CONSENT_TTL_SECONDS = 300

export interface ConsentRequest {
  clientId: string
  redirectUri: string
  codeChallenge: string
  orgId: string
  resource: string
  scope: string
  state: string | null
}

export async function sealConsent(userId: string, req: ConsentRequest): Promise<string> {
  return new SignJWT({ req })
    .setProtectedHeader({ alg: 'HS256', typ: 'consent+jwt' })
    .setSubject(userId)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${CONSENT_TTL_SECONDS}s`)
    .sign(getKey())
}

/** Rend la demande scellée, ou null si le sceau est faux, expiré ou émis pour une autre personne. */
export async function openConsent(token: string, userId: string): Promise<ConsentRequest | null> {
  try {
    const { payload } = await jwtVerify(token, getKey(), {
      audience: AUDIENCE,
      subject: userId,
      typ: 'consent+jwt',
      algorithms: ['HS256'],
    })
    return (payload.req as ConsentRequest) ?? null
  } catch {
    return null
  }
}

/** Seules adresses de retour admises : https, ou http vers cet ordinateur (hôte exact). */
export function isAllowedRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const u = new URL(value)
    if (u.username || u.password || u.hash) return false
    if (u.protocol === 'https:') return true
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
  } catch {
    return false
  }
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

export const STYLE = `body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#1f2937;background:#f9fafb;line-height:1.5}
.card{border:1px solid #e5e7eb;border-radius:12px;padding:1.5rem;background:#fff}h1{font-size:1.25rem;margin-top:0}
dt{color:#6b7280;font-size:.875rem}dd{margin:0 0 .75rem;font-weight:600;overflow-wrap:anywhere}
.note{background:#fef3c7;border-radius:8px;padding:.75rem;font-size:.9rem}
form{display:flex;gap:.75rem;margin-top:1.25rem}button{flex:1;min-height:44px;border-radius:8px;font:inherit;font-weight:600;cursor:pointer;border:1px solid #6b7280;background:#fff;color:#1f2937}
button.ok{background:#1d4ed8;border-color:#1d4ed8;color:#fff}`

/** Pages de l'autorisation : jamais en cache, jamais affichées dans un autre site. */
export const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  // Pas de form-action : Chrome l'applique aussi au renvoi vers l'application après l'accord.
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  // same-origin (et non no-referrer) : sinon le navigateur envoie « Origin: null » au POST.
  'Referrer-Policy': 'same-origin',
}

export function consentPage(p: {
  clientName: string | null
  redirectUri: string
  orgName: string
  account: string
  sealed: string
}): string {
  // Sans caractères invisibles : ils peuvent retourner ou masquer le texte affiché.
  const clientName = (p.clientName || '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 80) || 'Sans nom'
  const url = new URL(p.redirectUri)
  const destination = url.protocol === 'http:' ? `un programme sur cet ordinateur (${url.host})` : url.host
  return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Autoriser une application</title><style>${STYLE}</style></head><body><main class="card">
<h1>Autoriser cette application&nbsp;?</h1>
<dl><dt>L'accès sera envoyé à</dt><dd>${escapeHtml(destination)}</dd>
<dt>Nom donné par l'application (non vérifié)</dt><dd>${escapeHtml(clientName)}</dd>
<dt>Organisation</dt><dd>${escapeHtml(p.orgName)}</dd>
<dt>Votre compte</dt><dd>${escapeHtml(p.account)}</dd></dl>
<p>Pour cette organisation, elle pourra :</p>
<ul><li>créer, modifier et supprimer les canaux et les workflows ;</li>
<li>envoyer des messages et des e-mails, y compris à une adresse de son choix ;</li>
<li>lire l'historique des envois, avec les destinataires et les contenus ;</li>
<li>changer le nom d'expéditeur, l'adresse de réponse et le domaine d'envoi.</li></ul>
<p class="note">Vous n'avez rien demandé, ou vous ne reconnaissez pas l'adresse&nbsp;? Refusez.</p>
<form method="post" action="/api/oauth/authorize"><input type="hidden" name="consent" value="${escapeHtml(p.sealed)}">
<button name="decision" value="refuser">Refuser</button><button class="ok" name="decision" value="autoriser">Autoriser</button></form>
</main></body></html>`
}
