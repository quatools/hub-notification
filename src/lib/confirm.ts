/**
 * Confirmation par clic avant toute modification demandée par un lien.
 *
 * Même modèle que l'accord OAuth (lib/oauth/consent) : ouvrir un lien n'affiche
 * qu'un écran ; la demande affichée est scellée (JWT court, lié à la personne
 * connectée et à l'action) et seul le formulaire du hub peut la renvoyer.
 */
import { createHash } from 'crypto'
import { NextResponse } from 'next/server'
import { SignJWT, jwtVerify } from 'jose'
import { getKey } from '@/lib/oauth/jwt'
import { CONSENT_TTL_SECONDS, PAGE_HEADERS, STYLE, escapeHtml } from '@/lib/oauth/consent'

export type ConfirmAction = 'link' | 'link-admin' | 'team-invite'

const TYP = 'confirm+jwt'

export async function sealRequest<T extends object>(
  action: ConfirmAction,
  userId: string,
  data: T
): Promise<string> {
  return new SignJWT({ data })
    .setProtectedHeader({ alg: 'HS256', typ: TYP })
    .setSubject(userId)
    .setAudience(`confirm:${action}`)
    .setIssuedAt()
    .setExpirationTime(`${CONSENT_TTL_SECONDS}s`)
    .sign(getKey())
}

/** Rend la demande scellée, ou null (sceau faux, expiré, autre personne ou autre action). */
export async function openRequest<T extends object>(
  action: ConfirmAction,
  userId: string,
  sealed: unknown
): Promise<T | null> {
  if (typeof sealed !== 'string') return null
  try {
    const { payload } = await jwtVerify(sealed, getKey(), {
      audience: `confirm:${action}`,
      subject: userId,
      typ: TYP,
      algorithms: ['HS256'],
    })
    return (payload.data as T) ?? null
  } catch {
    return null
  }
}

/** Texte fourni par un tiers : sans caractères invisibles, longueur bornée. */
export function cleanLabel(value: unknown, fallback: string): string {
  return String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 80) || fallback
}

function page(title: string, body: string, status: number) {
  return new NextResponse(
    `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main class="card"><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`,
    { status, headers: PAGE_HEADERS }
  )
}

export function errorPage(title: string, message: string, status = 400) {
  return page(title, `<p>${escapeHtml(message)}</p>`, status)
}

export function confirmPage(p: {
  title: string
  facts: [label: string, value: string][]
  effects: string[]
  action: string
  sealed: string
  confirmLabel: string
}) {
  const facts = p.facts.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('')
  const effects = p.effects.map((e) => `<li>${escapeHtml(e)}</li>`).join('')
  return page(
    p.title,
    `<dl>${facts}</dl><p>En confirmant :</p><ul>${effects}</ul>
<p class="note">Vous n'avez rien demandé&nbsp;? Annulez.</p>
<form method="post" action="${escapeHtml(p.action)}"><input type="hidden" name="demande" value="${escapeHtml(p.sealed)}">
<button name="decision" value="annuler">Annuler</button><button class="ok" name="decision" value="confirmer">${escapeHtml(p.confirmLabel)}</button></form>`,
    200
  )
}

/**
 * Jetons déjà utilisés. En mémoire : le hub est un processus Node unique et ces
 * jetons vivent au plus quelques minutes (MAX_LINK_TTL_SECONDS + durée du sceau).
 */
const store = globalThis as typeof globalThis & { __hubUsedTokens?: Map<string, number> }
const used = (store.__hubUsedTokens ??= new Map<string, number>())

export function tokenId(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function isUsed(id: string): boolean {
  return (used.get(id) ?? 0) > Date.now()
}

/** Marque le jeton comme utilisé ; false s'il l'était déjà. */
export function takeToken(id: string, ttlSeconds: number): boolean {
  const now = Date.now()
  for (const [k, until] of used) if (until <= now) used.delete(k)
  if (used.has(id)) return false
  used.set(id, now + ttlSeconds * 1000)
  return true
}

/** Attend jusqu'à 3 s que le premier de deux envois simultanés ait abouti. */
export async function settled(done: () => Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    if (await done()) return true
    await new Promise((r) => setTimeout(r, 300))
  }
  return false
}

/** Rend un jeton après un échec technique, pour permettre un nouvel essai. */
export function releaseToken(id: string): void {
  used.delete(id)
}
