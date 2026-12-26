import type { NextRequest } from 'next/server'
import { baseUrl } from '@/lib/oauth/base-url'

/** La requête vient d'une page du hub (en-tête Origin, exigé). */
export function isSameSite(request: NextRequest): boolean {
  const origin = request.headers.get('origin')
  if (!origin) return false
  try {
    return new URL(origin).host === new URL(baseUrl(request)).host
  } catch {
    return false
  }
}

/**
 * Écriture envoyée par un AUTRE site ? Les navigateurs joignent toujours Origin
 * (ou Sec-Fetch-Site) à une écriture inter-sites ; un appel sans ces en-têtes ne
 * vient pas d'un navigateur et ne porte pas la session d'une autre personne.
 */
export function isForeignWrite(request: NextRequest): boolean {
  if (request.headers.get('origin')) return !isSameSite(request)
  const site = request.headers.get('sec-fetch-site')
  return !!site && site !== 'same-origin' && site !== 'none'
}
