// Essai de l'écran d'accord, contre une copie LOCALE du Hub et une fausse base.
// Usage : node tests/consentement.mjs http://localhost:3999 "<cookie de session fictif>" <orgId>
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'

const [, , B, cookie, ORG] = process.argv
assert.match(new URL(B).hostname, /^(localhost|127\.0\.0\.1)$/, 'copie locale seulement')
const RET = 'https://tiers.exemple.test/retour'
const post = (p, body, headers = {}) =>
  fetch(B + p, { method: 'POST', redirect: 'manual', headers, body })
const json = (p, o) => post(p, JSON.stringify(o), { 'content-type': 'application/json' })
let n = 0
const ok = (nom, vrai) => { assert.ok(vrai, nom); console.log(`ok ${++n} ${nom}`) }

const inscrire = (uri, nom) => json('/api/oauth/register', { redirect_uris: [uri], client_name: nom })
for (const u of ['http://localhost.pirate.test/x', 'http://pirate.test/x', 'javascript:alert(1)', 'https://a:b@x.test/'])
  ok(`adresse de retour refusée : ${u}`, (await inscrire(u)).status === 400)
for (const u of ['http://localhost:8080/cb', 'http://127.0.0.1:1234/cb', 'https://claude.ai/api/mcp/auth_callback'])
  ok(`adresse de retour admise : ${u}`, (await inscrire(u)).status === 201)

const { client_id } = await (await inscrire(RET, '\u202e<img src=x onerror=alert(1)>')).json()
const verifier = randomBytes(32).toString('hex')
const lien = '/api/oauth/authorize?' + new URLSearchParams({
  response_type: 'code', client_id, redirect_uri: RET, state: 'etat&1', code_challenge_method: 'S256',
  code_challenge: createHash('sha256').update(verifier).digest('base64url'), resource: `${B}/api/mcp/${ORG}` })

let r = await fetch(B + lien, { redirect: 'manual' })
ok('sans session : renvoi vers la connexion', r.status === 307 && r.headers.get('location').includes('/login?next='))
r = await fetch(B + lien, { redirect: 'manual', headers: { cookie } })
const html = await r.text()
ok('lien ouvert par un admin : un écran, aucun renvoi', r.status === 200 && !r.headers.get('location'))
ok('la destination est affichée', html.includes('tiers.exemple.test'))
ok("le nom de l'application est neutralisé", !html.includes('<img') && html.includes('&#60;img'))
ok('caractères invisibles retirés', !html.includes('\u202e'))
ok('la suppression et les envois sont annoncés', html.includes('supprimer les canaux') && html.includes('envoyer des messages'))
ok("le nom de l'organisation est neutralisé", !html.includes('<b>'))
ok('écran interdit dans un cadre', r.headers.get('x-frame-options') === 'DENY' && r.headers.get('content-security-policy').includes("frame-ancestors 'none'"))
ok('écran jamais en cache', r.headers.get('cache-control').includes('no-store'))
const sceau = html.match(/name="consent" value="([^"]+)"/)[1]

const envoyer = (champs, h = {}) => post('/api/oauth/authorize', new URLSearchParams(champs), { cookie, origin: B, ...h })
const oui = { consent: sceau, decision: 'autoriser' }
ok('envoi depuis un autre site refusé', (await envoyer(oui, { origin: 'https://pirate.test' })).status === 403)
ok('envoi avec origine nulle refusé', (await envoyer(oui, { origin: 'null' })).status === 403)
const sansOrigine = await post('/api/oauth/authorize', new URLSearchParams(oui), { cookie })
ok('envoi sans origine refusé', sansOrigine.status === 403)
ok('envoi sans session refusé', (await envoyer(oui, { cookie: '' })).status === 401)
ok('envoi sans sceau refusé', (await envoyer({ decision: 'autoriser' })).status === 400)
ok('sceau modifié refusé', (await envoyer({ ...oui, consent: sceau.slice(0, -4) + 'AAAA' })).status === 400)
r = await fetch(`${B}/api/mcp/${ORG}`, { method: 'POST', headers: { authorization: `Bearer ${sceau}`, 'content-type': 'application/json' }, body: '{}' })
ok("le sceau ne sert pas de jeton d'accès", r.status === 401)

r = await envoyer({ consent: sceau, decision: 'refuser' })
let l = new URL(r.headers.get('location'))
ok('refuser : access_denied, aucun code', r.status === 303 && l.searchParams.get('error') === 'access_denied' && !l.searchParams.get('code') && l.searchParams.get('state') === 'etat&1')
ok('sans décision : refus', new URL((await envoyer({ consent: sceau })).headers.get('location')).searchParams.get('error') === 'access_denied')

r = await envoyer(oui)
l = new URL(r.headers.get('location'))
const code = l.searchParams.get('code')
ok('autoriser : code envoyé à la bonne adresse', r.status === 303 && l.origin + l.pathname === RET && code && l.searchParams.get('state') === 'etat&1')
const echange = { grant_type: 'authorization_code', code, redirect_uri: RET, client_id, code_verifier: verifier }
r = await json('/api/oauth/token', echange)
const t = await r.json()
ok('le code donne un accès', r.status === 200 && t.access_token)
ok('le code ne sert pas deux fois', (await json('/api/oauth/token', echange)).status === 400)
r = await fetch(`${B}/api/mcp/${ORG}`, { method: 'POST', headers: { authorization: `Bearer ${t.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
ok("après l'accord, les outils répondent", r.status === 200 && (await r.text()).includes('list_channels'))
r = await json('/api/oauth/token', { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id })
ok('le renouvellement marche toujours', r.status === 200)
// Code émis pour un autre service sur les mêmes tables (FAUSSE_BASE : adresse de la fausse base locale)
if (process.env.FAUSSE_BASE) {
  const etranger = 'code-autre-service-' + randomBytes(4).toString('hex')
  const etranger2 = etranger + '-bis'
  for (const code of [etranger, etranger2]) await fetch(process.env.FAUSSE_BASE + '/rest/v1/oauth_auth_codes', { method: 'POST', body: JSON.stringify({
    code, client_id, redirect_uri: RET, code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    user_id: 'u', club_id: ORG, resource: `https://autre.exemple.test/api/mcp/${ORG}`, expires_at: new Date(Date.now() + 60000).toISOString() }) })
  r = await json('/api/oauth/token', { ...echange, code: etranger })
  ok("code d'un autre service refusé", r.status === 400 && (await r.json()).error_description === 'Code émis pour un autre service')
  r = await post('/api/oauth/token', JSON.stringify({ ...echange, code: etranger2 }), { 'content-type': 'application/json', 'x-forwarded-host': 'autre.exemple.test', 'x-forwarded-proto': 'https' })
  ok("code d'un autre service refusé même avec un en-tête falsifié", r.status === 400)
}
console.log(`${n} contrôles réussis`)
