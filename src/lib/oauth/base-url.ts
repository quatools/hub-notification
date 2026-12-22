/**
 * Détermine l'URL de base (origine) du déploiement courant depuis les headers
 * de la requête, pour que chaque déploiement (localhost, prod) se décrive
 * correctement dans les métadonnées OAuth.
 */

import { NextRequest } from 'next/server'

export function baseUrl(request: NextRequest): string {
  // X-Forwarded-Host n'est pas lu : l'appelant peut l'écrire, et cette adresse décide à
  // quel service appartient un accès. Le proxy (Caddy) transmet Host tel quel.
  const host = request.headers.get('host')
  if (host) {
    const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)
    return `${local ? 'http' : 'https'}://${host}`
  }
  return request.nextUrl.origin
}

/** URI canonique de la ressource MCP d'une organisation (= audience du token). */
export function mcpResource(base: string, orgId: string): string {
  return `${base}/api/mcp/${orgId}`
}
