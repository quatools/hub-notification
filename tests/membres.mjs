// Essais des rattachements, des invitations et du cloisonnement entre applications,
// contre une copie LOCALE du hub branchée sur tests/fausse-base.mjs.
//   node tests/fausse-base.mjs 54882
//   NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54882 (+ clés fictives,
//   MCP_OAUTH_SECRET (le même pour l'essai) et NOTIFICATION_API_KEYS={"baas-esport":"cle-club-fictive"}) next start -p 4078
//   node tests/membres.mjs http://localhost:4078 http://127.0.0.1:54882
import { createHmac } from 'node:crypto'

const [, , B = 'http://localhost:4078', F = 'http://127.0.0.1:54882'] = process.argv
for (const u of [B, F]) if (!/^(localhost|127\.0\.0\.1)$/.test(new URL(u).hostname)) throw new Error('copie locale seulement')

const id = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`
const CLUB = id(1), ALICE = id(2), BRUNO = id(3), CHLOE = id(4)
const DISCORD_ALICE = '900000000000000001'
const CLE_CLUB = 'cle-club-fictive'
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const maintenant = () => Math.floor(Date.now() / 1000)
const session = (uid) => `sb-127-auth-token=base64-${b64({
  access_token: `${b64({ alg: 'HS256' })}.${b64({ sub: uid, exp: maintenant() + 3600 })}.session-${uid}`,
  refresh_token: 'r', token_type: 'bearer', expires_in: 3600, expires_at: maintenant() + 3600, user: { id: uid } })}`
const J = { 'content-type': 'application/json' }
const go = (p, o = {}) => fetch(B + p, { redirect: 'manual', ...o })
const lire = (p, uid) => go(p, { headers: { cookie: session(uid) } })
const ecrire = (p, uid, corps, method = 'POST', h = {}) =>
  go(p, { method, headers: { ...J, origin: B, cookie: session(uid), ...h }, body: JSON.stringify(corps) })
const envoyer = (p, uid, champs, h = {}) =>
  go(p, { method: 'POST', headers: { origin: B, cookie: session(uid), ...h }, body: new URLSearchParams(champs) })
const etat = async () => (await fetch(F + '/_etat')).json()
const ajouter = (t, o) => fetch(`${F}/rest/v1/${t}`, { method: 'POST', body: JSON.stringify(o) })
let serie = 0
const jeton = (secret, p) => {
  const corps = b64({ exp: maintenant() + 120, n: ++serie, ...p }) // n : jamais deux jetons identiques
  return `${corps}.${createHmac('sha256', secret).update(corps).digest('base64url')}`
}
const sceau = (html) => html.match(/name="demande" value="([^"]+)"/)?.[1]
const emettre = (cle, corps) =>
  go('/api/notifications/emit', { method: 'POST', headers: { ...J, authorization: `Bearer ${cle}` }, body: JSON.stringify(corps) })

let n = 0, rates = 0
const ok = (nom, vrai) => { n++; if (!vrai) rates++; console.log(`${vrai ? 'ok   ' : 'ÉCHEC'} ${n} ${nom}`) }
const fiche = (e, uid) => e.recipients.find((x) => x.auth_user_id === uid)?.id
const porteur = (e, app, v) => e.recipient_identities.find((i) => i.kind === 'app' && i.app === app && i.value === v)?.recipient_id
/** Ouvre un lien puis confirme, comme une personne. */
const confirmer = async (chemin, uid) => {
  const r = await lire(chemin, uid)
  const s = r.status === 200 && sceau(await r.text())
  return s ? envoyer(chemin.split('?')[0], uid, { demande: s, decision: 'confirmer' }) : r
}

let app, cle3
/** Chaque partie repart des mêmes données : un échec n'en cache pas un autre. */
const depart = async (titre) => {
  if (titre) console.log(`\n# ${titre}`)
  await fetch(F + '/_vide', { method: 'POST' })
  app = (await (await ecrire('/api/developer/apps', BRUNO, { name: 'Appli Trois', slug: 'appli-trois' })).json()).app
  cle3 = (await (await ecrire(`/api/developer/apps/${app.id}/keys`, BRUNO, { label: 'x' })).json()).secret
}
let r
await depart()
ok('une application se crée et reçoit sa clé', !!app?.signing_secret && !!cle3)

await depart('Rattachement membre')
const lien3 = (p) => '/api/link?token=' + encodeURIComponent(jeton(app.signing_secret, { app: 'appli-trois', app_user_id: 'z1', ...p }))
const clubLien = (p) => '/api/link?token=' + encodeURIComponent(jeton(CLE_CLUB, { app: 'baas-esport', ...p }))
await confirmer(lien3({ discord_id: DISCORD_ALICE }), BRUNO)
let e = await etat()
ok("un compte Discord déclaré par une app ne donne pas la fiche d'une autre personne", fiche(e, ALICE) === 'f-alice' && porteur(e, 'baas-esport', 'membre-7') === 'f-alice')
ok("l'historique d'une autre personne reste chez elle", !(await (await lire('/api/user/history', BRUNO)).text()).includes('message pour Alice'))
ok('la personne qui confirme est bien reliée', porteur(e, 'appli-trois', 'z1') === fiche(e, BRUNO))

r = await lire(lien3({ app_user_id: 'z2', name: '<img src=x>\u202e' }), CHLOE)
let html = await r.text()
e = await etat()
ok('ouvrir le lien ne modifie rien', r.status === 200 && !porteur(e, 'appli-trois', 'z2') && !fiche(e, CHLOE))
ok('écran neutralisé, sans cadre ni cache', !html.includes('<img') && !html.includes('\u202e') && r.headers.get('x-frame-options') === 'DENY' && r.headers.get('cache-control')?.includes('no-store'))
const s2 = sceau(html) || ''
const oui = { demande: s2, decision: 'confirmer' }
ok('envoi depuis un autre site refusé', (await envoyer('/api/link', CHLOE, oui, { origin: 'https://autre.exemple.test' })).status === 403)
ok('sceau d’une autre personne refusé', (await envoyer('/api/link', BRUNO, oui)).status === 400)
ok('sceau d’une autre action refusé', (await envoyer('/api/link-admin', CHLOE, oui)).status === 400)
await envoyer('/api/link', CHLOE, { demande: s2, decision: 'annuler' })
ok('annuler ne modifie rien', !porteur(await etat(), 'appli-trois', 'z2'))
r = await envoyer('/api/link', CHLOE, oui)
e = await etat()
ok('confirmer relie et mène aux préférences', r.status === 303 && r.headers.get('location').endsWith('/preferences?linked=1') && !!fiche(e, CHLOE) && porteur(e, 'appli-trois', 'z2') === fiche(e, CHLOE))
r = await envoyer('/api/link', CHLOE, oui)
ok('demande renvoyée une fois relié : mène aux préférences', r.status === 303 && r.headers.get('location').endsWith('/preferences?linked=1'))
const double = async (chemin, uid) => {
  const s = sceau(await (await lire(chemin, uid)).text())
  return Promise.all([1, 2].map(() => envoyer(chemin.split('?')[0], uid, { demande: s, decision: 'confirmer' })))
}
let d2 = await double(lien3({ app_user_id: 'z9' }), CHLOE)
ok('double clic sur « Relier » : deux redirections', d2.every((x) => x.status === 303 && x.headers.get('location').endsWith('/preferences?linked=1')))
html = await (await lire(lien3({ app_user_id: 'z8' }), CHLOE)).text()
ok('textes', html.includes('<dt>Application</dt>') && html.replace(/&#39;/g, "'").includes("l'adresse e-mail ou le Discord que vous avez choisi")
  && (await (await lire('/api/link', CHLOE)).text()).includes('Ce lien est incomplet. Relancez depuis votre application.'))
r = await lire(lien3({ app_user_id: 'z2' }), CHLOE)
ok('déjà relié : préférences directement, sans écran', r.status === 307 && r.headers.get('location').endsWith('/preferences?linked=1'))
r = await lire(clubLien({ app_user_id: 'membre-7' }), BRUNO)
ok("une identité reliée à un autre compte n'est pas reprise", r.status === 409 && porteur(await etat(), 'baas-esport', 'membre-7') === 'f-alice')
ok('durée trop longue refusée', (await lire(lien3({ app_user_id: 'z3', exp: maintenant() + 86400 }), CHLOE)).status === 400)
ok('durée de 5 minutes admise', (await lire(lien3({ app_user_id: 'z3', exp: maintenant() + 300 }), CHLOE)).status === 200)
ok('sans session : connexion puis retour', (await go(clubLien({ app_user_id: 'q' }))).headers.get('location')?.includes('/login?next='))

await depart()
r = await confirmer(clubLien({ app_user_id: 'membre-8', discord_id: '900000000000000002' }), BRUNO)
e = await etat()
const ex = (i) => e.workflow_executions.find((x) => x.id === i).recipient_id
ok('premier rattachement : identité, historique et refus du club suivent', r.status === 303 && porteur(e, 'baas-esport', 'membre-8') === fiche(e, BRUNO) && ex('x2') === fiche(e, BRUNO) && e.user_optouts[0]?.recipient_id === fiche(e, BRUNO))
ok("ce qui vient d'une autre application reste en place", porteur(e, 'appli-deux', 'deux-8') === 'f-flottante' && ex('x3') === 'f-flottante')

await depart('Émission')
await ajouter('organizations', { id: id(5), app: 'appli-trois', name: 'Org Trois' })
await ajouter('events', { id: 'ev3', app: 'appli-trois', slug: 'trois.test', label: 'Trois', category: 'member', audiences: ['member'], supported_channels: ['email'], is_active: true })
await ajouter('channels', { id: 'c-trois', org_id: id(5), user_id: BRUNO, type: 'email', label: 'Membre', config: { recipient: 'member' }, is_active: true, is_verified: true })
await ajouter('workflows', { id: 'w3', org_id: id(5), event_id: 'ev3', channel_id: 'c-trois', created_by: BRUNO, is_active: true })
await ajouter('workflow_steps', { id: 's3', workflow_id: 'w3', subject: 'T', body: 'T', format: 'text', step_order: 1 })
await ajouter('org_admins', { org_id: id(5), auth_user_id: BRUNO, role: 'owner' })
const m3 = (d) => emettre(cle3, { event: 'trois.test', org_id: id(5), payload: {}, recipients: [d] })
const derniere = async () => (await etat()).workflow_executions.at(-1)
await m3({ app_user_id: 'inconnu', discord_id: DISCORD_ALICE, email: 'fourni@exemple.test' })
let x = await derniere()
ok("une app inconnue ne se rattache pas à la fiche d'une autre", porteur(await etat(), 'appli-trois', 'inconnu') !== 'f-alice' && x.recipient_id !== 'f-alice')
ok("l'envoi part à l'adresse fournie par l'app", x.destination === 'fourni@exemple.test')
await m3({ discord_id: DISCORD_ALICE })
const a = (await derniere()).recipient_id
await m3({ discord_id: DISCORD_ALICE })
ok('sans identifiant de membre : même fiche à chaque envoi, propre à cette app', a !== 'f-alice' && (await derniere()).recipient_id === a)
r = await emettre(CLE_CLUB, { event: 'baas.test', org_id: CLUB, payload: {}, recipients: [{ app_user_id: 'membre-7', email: 'a@exemple.test', discord_id: DISCORD_ALICE, name: 'Autre nom' }] })
x = await derniere()
ok('club : le membre connu est reconnu et ses réglages suivis', (await r.json()).dispatched === 1 && x.recipient_id === 'f-alice' && x.channel_id === 'c-alice')
ok("club : l'adresse choisie par le membre n'est pas inscrite", x.destination === null)
ok('une fiche réclamée garde son nom', (await etat()).recipients.find((f) => f.id === 'f-alice')?.display_name === 'Alice')
const journal = await (await lire(`/api/admin/logs?org_id=${CLUB}`, ALICE)).text()
ok('journal du club : envois visibles, adresse choisie absente (anciennes lignes comprises)', journal.includes('message pour Alice') && !journal.includes('prive-alice'))
ok('tableau de bord du club : adresse choisie absente', !(await (await lire(`/api/admin/dashboard?org_id=${CLUB}`, ALICE)).text()).includes('prive-alice'))
const histo = (await (await lire('/api/user/history', ALICE)).json()).items
ok('le membre voit toujours sa propre adresse', histo.length === 2 && histo.every((i) => i.destination === 'prive-alice@exemple.test'))
await emettre(CLE_CLUB, { event: 'baas.test', org_id: CLUB, payload: {}, recipients: [{ email: 'client@exemple.test', name: 'Client' }] })
ok('destinataire connu par son seul email : envoi inchangé', (await derniere()).destination === 'client@exemple.test')

await depart('Accès administrateur')
const lienAdmin = (p = {}) => '/api/link-admin?token=' + encodeURIComponent(jeton(app.signing_secret, { app: 'appli-trois', app_user_id: 'z', scope: 'admin', org_id: id(6), ...p }))
await ajouter('organizations', { id: id(6), app: 'appli-trois', name: 'Org Six' })
const role = async (org, uid) => (await etat()).org_admins.find((o) => o.org_id === org && o.auth_user_id === uid)?.role
const la = lienAdmin()
r = await lire(la, CHLOE); html = await r.text()
ok('ouvrir le lien ne donne aucun droit', r.status === 200 && html.includes('Org Six') && !(await role(id(6), CHLOE)))
r = await envoyer('/api/link-admin', CHLOE, { demande: sceau(html) || '', decision: 'confirmer' })
ok('confirmer : première personne propriétaire', r.headers.get('location')?.endsWith(`/admin?org=${id(6)}`) && (await role(id(6), CHLOE)) === 'owner')
ok('déjà dans l’équipe : accès direct', (await lire(lienAdmin(), CHLOE)).headers.get('location')?.endsWith(`/admin?org=${id(6)}`))
await confirmer(la, ALICE)
ok('le même lien ne sert pas à une autre personne', !(await role(id(6), ALICE)))
await confirmer(lienAdmin(), ALICE)
ok('un nouveau lien : la suivante est admin', (await role(id(6), ALICE)) === 'admin')
ok("org d'une autre app refusée", (await lire(lienAdmin({ org_id: CLUB }), CHLOE)).status === 404)

await depart("Invitations d'équipe")
const inviter = async (role) => {
  const u = new URL((await (await ecrire('/api/admin/team/invite', ALICE, { org_id: CLUB, role })).json()).invite_url)
  return u.pathname + u.search
}
const equipe = async () => (await (await lire(`/api/admin/team?org_id=${CLUB}`, ALICE)).json()).team
const inv = await inviter('admin')
ok("une invitation en attente n'apparaît pas dans l'équipe", (await equipe()).length === 1)
r = await lire(inv, BRUNO)
ok("ouvrir l'invitation n'ajoute personne", r.status === 200 && !(await role(CLUB, BRUNO)))
r = await confirmer(inv, BRUNO)
ok('confirmer ajoute la personne', r.status === 303 && (await role(CLUB, BRUNO)) === 'admin' && (await equipe()).length === 2)
await confirmer(inv, CHLOE)
ok('une invitation ne sert qu’une fois', !(await role(CLUB, CHLOE)))
d2 = await double(await inviter('admin'), CHLOE)
ok('double clic sur « Rejoindre » : deux redirections', d2.every((x) => x.status === 303))
await ecrire('/api/admin/team/member', ALICE, { org_id: CLUB, user_id: CHLOE }, 'DELETE')
const autre = await inviter('admin')
r = await ecrire('/api/admin/team/member', ALICE, { org_id: CLUB, user_id: BRUNO }, 'DELETE')
await confirmer(inv, BRUNO)
ok('après retrait, le lien ne marche plus', r.status === 200 && !(await role(CLUB, BRUNO)))
await confirmer(autre, BRUNO)
ok('après retrait, les autres liens ouverts non plus', !(await role(CLUB, BRUNO)))
const [p1, p2] = await inviter('owner').then((l) => Promise.all([confirmer(l, BRUNO), confirmer(l, CHLOE)]))
ok('deux acceptations simultanées : une seule passe, avec le rôle prévu', [p1, p2].filter((x) => x.status === 303).length === 1 && [await role(CLUB, BRUNO), await role(CLUB, CHLOE)].filter((x) => x === 'owner').length === 1)

await depart('Divers')
await ajouter('organizations', { id: id(6), app: 'appli-trois', name: 'Org Six' })
ok('écriture admin depuis un autre site refusée', (await ecrire('/api/admin/team/invite', ALICE, { org_id: CLUB }, 'POST', { origin: 'https://autre.exemple.test', 'content-type': 'text/plain' })).status === 403)
const statut = async (cle, org) => (await go(`/api/notifications/status?org_id=${org}`, { headers: { authorization: `Bearer ${cle}` } })).json()
ok("état d'une org : rien pour une autre app", JSON.stringify(await statut(cle3, CLUB)) === '{"channels":0,"workflows":0,"configured":false}')
ok("état d'une org : inchangé pour le club", JSON.stringify(await statut(CLE_CLUB, CLUB)) === '{"channels":1,"workflows":1,"configured":true}')
ok('réglages d’une org étrangère refusés', (await lire(`/api/user/preferences?org_id=${id(6)}`, BRUNO)).status === 403 && (await lire(`/api/user/optouts?org_id=${id(6)}`, BRUNO)).status === 403)
ok('réglages de son club accessibles', (await lire(`/api/user/preferences?org_id=${CLUB}`, ALICE)).status === 200 && (await lire(`/api/user/optouts?org_id=${CLUB}`, ALICE)).status === 200)
const st = b64({ uid: ALICE, exp: maintenant() + 600 })
const etatDiscord = `${st}.${createHmac('sha256', process.env.MCP_OAUTH_SECRET || 'essai-'.repeat(8)).update(st).digest('base64url')}`
const retour = async (uid) => new URL((await lire(`/api/user/channels/discord/callback?code=x&state=${etatDiscord}`, uid)).headers.get('location')).searchParams.get('error_code')
ok('retour Discord : réservé à la personne qui a lancé la demande', (await retour(BRUNO)) === 'discord_link_failed' && (await retour(ALICE)) === 'discord_not_configured')
await ecrire(`/api/developer/apps/${app.id}`, BRUNO, {}, 'DELETE')
r = await ecrire('/api/developer/apps', CHLOE, { name: 'Reprise', slug: 'appli-trois' })
ok("l'identifiant d'une application supprimée n'est pas réattribué", r.status >= 400 && !(await etat()).apps.some((o) => o.slug === 'appli-trois'))

console.log(`\n${n - rates}/${n} contrôles réussis`)
process.exitCode = rates ? 1 : 0
