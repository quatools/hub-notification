// Essais des désabonnements (mêmes prérequis que tests/membres.mjs, même usage).
import { createHmac } from 'node:crypto'

const [, , B = 'http://localhost:4078', F = 'http://127.0.0.1:54882'] = process.argv
for (const u of [B, F]) if (!/^(localhost|127\.0\.0\.1)$/.test(new URL(u).hostname)) throw new Error('copie locale seulement')
const CLUB = '11111111-1111-4111-8111-111111111111'
const CHLOE = '44444444-4444-4444-8444-444444444444', ANCIEN = '99999999-9999-4999-8999-999999999999'
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const maintenant = () => Math.floor(Date.now() / 1000)
let r
const J = { 'content-type': 'application/json' }
const etat = async () => (await fetch(F + '/_etat')).json()
const vide = () => fetch(F + '/_vide', { method: 'POST' })
const panne = (methode, table) => fetch(F + '/_panne', { method: 'POST', body: JSON.stringify({ methode, table }) })
const ajouter = (t, o) => fetch(`${F}/rest/v1/${t}`, { method: 'POST', body: JSON.stringify(o) })
const emettre = (d) => fetch(B + '/api/notifications/emit', { method: 'POST', headers: { ...J, authorization: 'Bearer cle-club-fictive' },
  body: JSON.stringify({ event: 'baas.test', org_id: CLUB, payload: {}, recipients: [d] }) })
const envois = async (d) => { const r = await emettre(d); return r.ok ? (await r.json()).dispatched : `http ${r.status}` }
const lien = (r, w = 'w1') => {
  const corps = Buffer.from(JSON.stringify({ r, w })).toString('base64url')
  return `${B}/api/unsubscribe?token=${corps}.${createHmac('sha256', process.env.MCP_OAUTH_SECRET || 'essai-'.repeat(8)).update(corps).digest('base64url')}`
}
let n = 0, rates = 0
const ok = (nom, vrai) => { n++; if (!vrai) rates++; console.log(`${vrai ? 'ok   ' : 'ÉCHEC'} ${n} ${nom}`) }

console.log('# Destinataire connu par son seul email')
await vide()
const client = { email: 'Client@exemple.test', name: 'Client' }
const premier = await envois(client), second = await envois(client)
let e = await etat()
const [x1, x2] = e.workflow_executions.slice(-2)
ok('deux envois, une seule fiche', premier === 1 && second === 1 && x1.recipient_id === x2.recipient_id)
ok('le lien de désabonnement répond', (await fetch(lien(x1.recipient_id), { method: 'POST' })).status === 200)
ok('après désabonnement, rien ne part', (await envois(client)) === 0)
ok('une autre adresse reçoit toujours', (await envois({ email: 'autre@exemple.test' })) === 1)
await vide()
await ajouter('recipients', { id: 'vieille', display_name: 'Client' })
await ajouter('recipient_identities', { recipient_id: 'vieille', kind: 'email', app: null, value: 'client@exemple.test', is_key: false })
await ajouter('user_optouts', { recipient_id: 'vieille', workflow_id: 'w1' })
ok('un refus posé avant la correction est respecté', (await envois(client)) === 0)
await vide()
await Promise.all([1, 2, 3, 4, 5].map(() => envois(client)))
e = await etat()
ok('envois simultanés : une seule fiche', new Set(e.workflow_executions.slice(3).map((x) => x.recipient_id)).size === 1 && e.recipients.length === 3)
await panne('GET', 'user_optouts')
ok('refus illisibles : aucun envoi', (await envois(client)) === 'http 503')

console.log('\n# Anciennes fiches Discord, sans application')
const D = '900000000000000077'
const ancienne = async (extra = {}) => {
  await vide()
  await ajouter('recipients', { id: 'anc', display_name: 'Ancien', ...extra })
  await ajouter('recipient_identities', { recipient_id: 'anc', kind: 'discord', app: null, value: D, is_key: true })
}
const membre = { app_user_id: 'm-77', discord_id: D, email: 'm77@exemple.test' }
const intacte = async () => (await etat()).recipient_identities.filter((i) => i.recipient_id === 'anc').length === 1
await ancienne()
ok('sans refus : le message part', (await envois(membre)) === 1)
await ancienne(); await ajouter('user_optouts', { recipient_id: 'anc', workflow_id: 'w1' })
ok('avec refus : rien ne part, ni au premier envoi ni aux suivants', (await envois(membre)) === 0 && (await envois(membre)) === 0)
ok("rien n'est rattaché à l'ancienne fiche", await intacte())
ok('avec refus, Discord seul : rien ne part', (await envois({ discord_id: D })) === 0)
await ancienne({ dnd_enabled: true })
ok('« ne pas déranger » : rien ne part', (await envois(membre)) === 0)
await ancienne(); await ajouter('recipient_event_prefs', { recipient_id: 'anc', event_id: 'ev1', is_enabled: false })
ok('événement coupé : rien ne part', (await envois(membre)) === 0)
await ancienne({ auth_user_id: ANCIEN, is_claimed: true })
await ajouter('channels', { id: 'c-anc', org_id: null, user_id: ANCIEN, type: 'email', label: 'x', config: { email: 'prive-ancien@exemple.test' }, is_active: true, is_verified: true })
await envois(membre)
e = await etat()
ok("ses canaux ne sont pas ouverts : l'envoi va à l'adresse fournie par l'app", e.workflow_executions.at(-1).channel_id === 'c-club' && e.workflow_executions.at(-1).destination === membre.email && (await intacte()))
await ancienne(); await ajouter('user_optouts', { recipient_id: 'anc', workflow_id: 'w1' })
await panne('GET', 'recipient_identities')
ok('identités illisibles : aucun message au membre', (await envois(membre)) !== 1 || (await etat()).workflow_executions.at(-1).recipient_id === null)
await ancienne(); await ajouter('user_optouts', { recipient_id: 'anc', workflow_id: 'w1' })
await ajouter('recipient_identities', { recipient_id: 'anc', kind: 'discord', app: 'baas-esport', value: D, is_key: true })
const repris = await envois(membre)
e = await etat()
ok('fiche reprise : reconnue par le club, refus respecté', repris === 0 && e.recipient_identities.some((i) => i.recipient_id === 'anc' && i.value === 'm-77'))
await envois({ ...membre, app_user_id: 'm-78' })
ok('un second membre au même Discord ne prend pas cette fiche', !(await etat()).recipient_identities.some((i) => i.recipient_id === 'anc' && i.value === 'm-78'))

console.log('\n# Rattachement puis désabonnement')
const session = `sb-127-auth-token=base64-${b64({ access_token: `${b64({ alg: 'HS256' })}.${b64({ sub: CHLOE, exp: maintenant() + 3600 })}.session-${CHLOE}`,
  refresh_token: 'r', token_type: 'bearer', expires_in: 3600, expires_at: maintenant() + 3600, user: { id: CHLOE } })}`
const relier = async (p) => {
  const corps = b64({ app: 'baas-esport', exp: maintenant() + 120, n: Math.random(), ...p })
  const t = `${corps}.${createHmac('sha256', 'cle-club-fictive').update(corps).digest('base64url')}`
  const page = await (await fetch(`${B}/api/link?token=${t}`, { headers: { cookie: session } })).text()
  return (await fetch(B + '/api/link', { method: 'POST', redirect: 'manual', headers: { origin: B, cookie: session },
    body: new URLSearchParams({ demande: page.match(/name="demande" value="([^"]+)"/)[1], decision: 'confirmer' }) })).status
}
await ancienne(); await ajouter('user_optouts', { recipient_id: 'anc', workflow_id: 'w1' })
ok("les refus d'une ancienne fiche suivent la personne qui se relie", (await relier({ app_user_id: 'm-77', discord_id: D })) === 303 && (await envois(membre)) === 0 && (await intacte()))
await vide()
await envois({ app_user_id: 'm-90', email: 'm90@exemple.test' })
const vieux = (await etat()).workflow_executions.at(-1).recipient_id
await panne('POST', 'claim_app_identity')
ok('rattachement en échec : erreur claire, rien ne change', (await relier({ app_user_id: 'm-90' })) === 500 && (await etat()).recipients.some((x) => x.id === vieux))
await fetch(F + '/_panne', { method: 'POST', body: '{}' })
await relier({ app_user_id: 'm-90' })
ok("l'ancienne fiche a disparu, le membre reçoit toujours", !(await etat()).recipients.some((x) => x.id === vieux) && (await envois({ app_user_id: 'm-90', email: 'm90@exemple.test' })) === 1)
r = await fetch(lien(vieux))
ok("l'ancien lien agit sur la fiche actuelle : rien ne part ensuite", r.status === 200 && (await r.text()).includes("C'est noté") && (await envois({ app_user_id: 'm-90', email: 'm90@exemple.test' })) === 0)
r = await fetch(lien('fiche-disparue'))
ok("lien qui ne désigne plus personne : on le dit", r.status === 410 && (await r.text()).replace(/&#39;/g, "'").includes("n'a pas marché") && (await fetch(lien('fiche-disparue'), { method: 'POST' })).status === 410)
await panne('POST', 'user_optouts')
ok("écriture en échec : on le dit", (await fetch(lien('f-alice'))).status === 500)
await vide()
await Promise.all([1, 2, 3, 4].map(() => envois({ app_user_id: 'm-91', email: 'm91@exemple.test' })))
ok('envois simultanés pour un nouveau membre : une seule fiche', new Set((await etat()).workflow_executions.slice(3).map((x) => x.recipient_id)).size === 1)
console.log('\n# Choix liés à une adresse')
const adresse = 'z@exemple.test'
const complet = { app_user_id: 'm-95', email: adresse }
await vide()
await envois({ email: adresse })
let fiche = (await etat()).workflow_executions.at(-1).recipient_id
await ajouter('user_optouts', { recipient_id: fiche, workflow_id: 'w1' })
ok("refus posé par email seul : respecté quand l'app donne ensuite un identifiant", (await envois(complet)) === 0 && (await envois(complet)) === 0)
ok("l'identifiant seul, sans cette adresse, n'est pas concerné", (await envois({ app_user_id: 'm-96', email: 'autre@exemple.test' })) === 1)
for (const [nom, choix] of [['« ne pas déranger »', 'dnd'], ['événement coupé', 'evenement']]) {
  await vide()
  await envois(complet)
  fiche = (await etat()).workflow_executions.at(-1).recipient_id
  if (choix === 'dnd') await fetch(`${F}/rest/v1/recipients?id=eq.${fiche}`, { method: 'PATCH', body: JSON.stringify({ dnd_enabled: true }) })
  else await ajouter('recipient_event_prefs', { recipient_id: fiche, event_id: 'ev1', is_enabled: false })
  ok(`${nom} : respecté aussi quand l'app ne donne que l'email`, (await envois({ email: adresse })) === 0)
}
await vide()
await envois({ email: adresse })
fiche = (await etat()).workflow_executions.at(-1).recipient_id
await ajouter('user_optouts', { recipient_id: fiche, workflow_id: 'w1' })
ok('le refus posé par email suit la personne qui se relie', (await relier({ app_user_id: 'm-95', email: adresse })) === 303
  && (await etat()).user_optouts.some((o) => o.recipient_id !== fiche && o.workflow_id === 'w1') && (await envois(complet)) === 0)
e = await etat()
const moi = e.recipients.find((x) => x.auth_user_id === CHLOE).id
await fetch(`${F}/rest/v1/user_optouts?recipient_id=eq.${moi}`, { method: 'DELETE' })
ok('la personne reliée peut réactiver : ses réglages font foi', (await envois(complet)) === 1)
console.log(`\n${n - rates}/${n} contrôles réussis`)
process.exitCode = rates ? 1 : 0
