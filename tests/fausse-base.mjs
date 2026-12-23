// Fausse base en mémoire pour les essais locaux : imite PostgREST et l'Auth de
// Supabase pour les seules requêtes du hub. Données inventées, aucun réseau externe.
// Usage : node tests/fausse-base.mjs [port]   (GET /_etat, POST /_vide,
// POST /_panne { methode, table } : fait échouer les requêtes correspondantes jusqu'à /_vide)
import http from 'node:http'
import { randomUUID } from 'node:crypto'

const PORT = Number(process.argv[2] || 54882)
const id = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`
const CLUB = id(1), ALICE = id(2), BRUNO = id(3), CHLOE = id(4)
const COMPTES = {
  [ALICE]: { email: 'alice@exemple.test', discord: '900000000000000001' },
  [BRUNO]: { email: 'bruno@exemple.test', discord: '900000000000000002' },
  [CHLOE]: { email: 'chloe@exemple.test', discord: null },
}
const initial = () => ({
  oauth_clients: [], oauth_auth_codes: [], oauth_refresh_tokens: [],
  clubs: [{ id: CLUB, name: 'Club Fictif', slug: 'fictif' }],
  club_admins: [{ id: 'ca1', user_id: ALICE, club_id: CLUB, is_active: true }],
  org_admins: [{ id: 'oa1', org_id: CLUB, auth_user_id: ALICE, role: 'owner', created_at: '2026-01-01T00:00:00Z' }],
  organizations: [], apps: [], api_keys: [], org_settings: [], recipient_event_prefs: [], recipient_moves: [],
  events: [
    { id: 'ev1', app: 'baas-esport', slug: 'baas.test', label: 'Essai club', category: 'member', audiences: ['member'], supported_channels: ['email'], is_active: true },
    { id: 'ev2', app: 'appli-deux', slug: 'deux.test', label: 'Essai deux', category: 'member', audiences: ['member'], supported_channels: ['email'], is_active: true },
  ],
  channels: [
    { id: 'c-club', org_id: CLUB, user_id: ALICE, type: 'email', label: 'Membre', config: { recipient: 'member' }, is_active: true, is_verified: true },
    { id: 'c-alice', org_id: null, user_id: ALICE, type: 'email', label: 'alice', config: { email: 'prive-alice@exemple.test' }, is_active: true, is_verified: true },
  ],
  workflows: [
    { id: 'w1', org_id: CLUB, event_id: 'ev1', channel_id: 'c-club', created_by: ALICE, is_active: true },
  ],
  workflow_steps: [
    { id: 's1', workflow_id: 'w1', subject: 'Essai', body: 'Bonjour', format: 'text', step_order: 1 },
  ],
  recipients: [
    { id: 'f-alice', auth_user_id: ALICE, is_claimed: true, display_name: 'Alice' },
    { id: 'f-flottante', auth_user_id: null, is_claimed: false, display_name: 'Membre 8' },
  ],
  recipient_identities: [
    { id: 'i1', recipient_id: 'f-alice', kind: 'discord', app: null, value: COMPTES[ALICE].discord, is_key: true },
    { id: 'i2', recipient_id: 'f-alice', kind: 'app', app: 'baas-esport', value: 'membre-7', is_key: true },
    // Ancienne fiche flottante connue de deux applications
    { id: 'i3', recipient_id: 'f-flottante', kind: 'app', app: 'baas-esport', value: 'membre-8', is_key: true },
    { id: 'i4', recipient_id: 'f-flottante', kind: 'app', app: 'appli-deux', value: 'deux-8', is_key: true },
    { id: 'i5', recipient_id: 'f-flottante', kind: 'discord', app: null, value: COMPTES[BRUNO].discord, is_key: true },
  ],
  user_optouts: [{ id: 'o1', recipient_id: 'f-flottante', workflow_id: 'w1', created_at: '2026-01-01T00:00:00Z' }],
  workflow_executions: [
    { id: 'x1', recipient_id: 'f-alice', org_id: CLUB, event_slug: 'baas.test', status: 'sent', channel_id: 'c-alice', destination: 'prive-alice@exemple.test', rendered_content: { body: 'message pour Alice' }, created_at: new Date().toISOString() },
    { id: 'x2', recipient_id: 'f-flottante', org_id: CLUB, event_slug: 'baas.test', status: 'sent', channel_id: 'c-club', destination: 'm8@exemple.test', rendered_content: { body: 'message club' }, created_at: '2026-01-02T00:00:00Z' },
    { id: 'x3', recipient_id: 'f-flottante', org_id: null, event_slug: 'deux.test', status: 'sent', channel_id: 'c-club', destination: 'm8@exemple.test', rendered_content: { body: 'message deux' }, created_at: '2026-01-02T00:00:00Z' },
  ],
})
let T = initial()
let panne = null // { methode, table } : prochaine requête à faire échouer

// Index uniques de la vraie base utiles aux essais.
const UNIQUES = {
  recipient_identities: (o) => (o.is_key ? [o.kind, o.app ?? '', o.value] : null),
  recipients: (o) => (o.auth_user_id ? [o.auth_user_id] : null),
  org_admins: (o) => [o.org_id, o.auth_user_id],
  user_optouts: (o) => (o.recipient_id ? [o.recipient_id, o.workflow_id] : null),
  apps: (o) => [o.slug],
  recipient_event_prefs: (o) => [o.recipient_id, o.event_id],
  recipient_moves: (o) => [o.from_id, o.app, o.to_id],
}
const conflit = (t, o) => {
  const cle = UNIQUES[t]?.(o)
  return cle && T[t].find((x) => x !== o && JSON.stringify(UNIQUES[t](x)) === JSON.stringify(cle))
}
const DEFAUTS = {
  apps: () => ({ status: 'trial', send_count: 0, trial_limit: 20 }),
  recipients: () => ({ auth_user_id: null, is_claimed: false, dnd_enabled: false, default_channel_id: null }),
  oauth_auth_codes: () => ({ used: false }),
  oauth_refresh_tokens: () => ({ revoked: false }),
}
const teste = (v, op) => {
  if (op.startsWith('not.')) return !teste(v, op.slice(4))
  const i = op.indexOf('.'), nom = op.slice(0, i), arg = op.slice(i + 1)
  if (nom === 'is') return arg === 'null' ? v == null : String(v) === arg
  if (nom === 'eq') return v != null && String(v) === arg
  if (nom === 'in') return arg.slice(1, -1).split(',').map((x) => x.replace(/^"|"$/g, '')).includes(String(v))
  if (nom === 'gte') return v >= arg
  if (nom === 'lt') return v != null && v < arg
  throw new Error(`filtre non prévu : ${op}`)
}
const RESERVES = ['select', 'limit', 'order', 'offset', 'on_conflict', 'columns']
// Jointures : alias:cle(...) vers un parent, workflow_steps(...) vers les enfants.
const joindre = (o, select) => {
  const r = { ...o }
  for (const [, alias, cle] of select.matchAll(/(\w+):(\w+)\s*\(/g)) {
    const parent = T[alias]?.find((x) => x.id === o[cle])
    r[alias] = parent ? { ...parent } : null
  }
  if (/workflow_steps\s*\(/.test(select)) r.workflow_steps = T.workflow_steps.filter((s) => s.workflow_id === o.id)
  return r
}
// Même règle que la migration 019 (vérifiée, elle, par tests/migration-019.mjs).
const rattacher = (p) => {
  const ids = T.recipient_identities
  const poser = (t, o) => { if (!conflit(t, o)) T[t].push({ id: randomUUID(), ...o }) }
  const cle = ids.find((i) => i.kind === 'app' && i.app === p.p_app && i.value === p.p_app_user_id && i.is_key)
  const de = T.recipients.find((x) => x.id === cle?.recipient_id)
  if (de?.auth_user_id && de.auth_user_id !== p.p_auth_user_id) return 'taken'
  let vers = T.recipients.find((x) => x.auth_user_id === p.p_auth_user_id)
  if (!vers) T.recipients.push((vers = { id: randomUUID(), ...DEFAUTS.recipients(), auth_user_id: p.p_auth_user_id }))
  Object.assign(vers, { is_claimed: true, display_name: p.p_name ?? vers.display_name })
  const source = de && de.id !== vers.id ? de.id : null
  const discords = [p.p_discord_id, COMPTES[p.p_auth_user_id]?.discord,
    ...ids.filter((i) => i.recipient_id === source && i.kind === 'discord' && (!i.app || i.app === p.p_app)).map((i) => i.value)]
  const sources = new Set([source, ...ids.filter((i) => i.kind === 'discord' && !i.app && i.is_key && discords.includes(i.value)).map((i) => i.recipient_id)])
  for (const i of ids) if (i.kind === 'email' && (!i.app || i.app === p.p_app) && i.value === p.p_email?.trim().toLowerCase()
    && !T.recipients.find((x) => x.id === i.recipient_id)?.auth_user_id
    && !ids.some((k) => k.recipient_id === i.recipient_id && ['app', 'discord'].includes(k.kind))) sources.add(i.recipient_id)
  sources.delete(null); sources.delete(vers.id)
  const evs = T.events.filter((e) => e.app === p.p_app)
  const wfs = T.workflows.filter((w) => evs.some((e) => e.id === w.event_id)).map((w) => w.id)
  for (const s of sources) {
    for (const o of T.user_optouts.filter((o) => o.recipient_id === s && wfs.includes(o.workflow_id)))
      poser('user_optouts', { recipient_id: vers.id, workflow_id: o.workflow_id, reason: o.reason })
    const dnd = T.recipients.find((x) => x.id === s)?.dnd_enabled
    for (const e of evs) if (dnd || T.recipient_event_prefs.some((x) => x.recipient_id === s && x.event_id === e.id && !x.is_enabled))
      poser('recipient_event_prefs', { recipient_id: vers.id, event_id: e.id, is_enabled: false })
    poser('recipient_moves', { from_id: s, app: p.p_app, to_id: vers.id })
  }
  if (source) {
    for (const x of T.workflow_executions) if (x.recipient_id === source && evs.some((e) => e.slug === x.event_slug)) x.recipient_id = vers.id
    for (const i of ids) if (i.recipient_id === source && i.app === p.p_app) i.recipient_id = vers.id
    T.user_optouts = T.user_optouts.filter((o) => o.recipient_id !== source || !wfs.includes(o.workflow_id))
    if (!ids.some((i) => i.recipient_id === source && i.is_key) && ![...T.workflow_executions, ...T.user_optouts].some((o) => o.recipient_id === source))
      T.recipients = T.recipients.filter((x) => x.id !== source)
  }
  poser('recipient_identities', { recipient_id: vers.id, kind: 'app', app: p.p_app, value: p.p_app_user_id, is_key: true })
  if (p.p_email) poser('recipient_identities', { recipient_id: vers.id, kind: 'email', app: p.p_app, value: p.p_email.toLowerCase(), is_key: false })
  return 'ok'
}
const compte = (uid) => ({ id: uid, aud: 'authenticated', email: COMPTES[uid]?.email, identities: [], user_metadata: {} })
const lire = (q) => new Promise((k) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => k(b)) })

http.createServer(async (q, r) => {
  const u = new URL(q.url, 'http://x')
  const corps = await lire(q)
  const out = (s, j, h = {}) => {
    r.writeHead(s, { 'content-type': 'application/json', ...h })
    r.end(q.method === 'HEAD' || s === 204 ? undefined : JSON.stringify(j))
  }
  try {
    if (u.pathname === '/_etat') return out(200, T)
    if (u.pathname === '/_vide') { T = initial(); panne = null; return out(200, {}) }
    if (u.pathname === '/_panne') { panne = JSON.parse(corps); return out(200, {}) }
    if (panne && q.method === panne.methode && u.pathname.endsWith('/' + panne.table)) return out(500, { message: 'panne simulée' })
    if (u.pathname === '/auth/v1/user') {
      // Le jeton d'essai se termine par « .session-<id> »
      const uid = (q.headers.authorization || '').split('.session-')[1]
      return COMPTES[uid] ? out(200, compte(uid)) : out(401, { msg: 'non' })
    }
    if (u.pathname.startsWith('/auth/v1/admin/users/')) return out(200, compte(u.pathname.split('/').pop()))
    const rpc = u.pathname.split('/rpc/')[1]
    if (rpc) {
      const p = corps ? JSON.parse(corps) : {}
      if (rpc === 'discord_id_for_user') return out(200, COMPTES[p.user_uuid]?.discord ?? null)
      if (rpc === 'get_user_clubs') {
        return out(200, T.club_admins.filter((c) => c.user_id === p.user_uuid)
          .map((c) => ({ club_id: c.club_id, club_name: 'Club Fictif', club_slug: 'fictif', role: 'admin' })))
      }
      if (rpc === 'claim_app_identity') return out(200, rattacher(p))
      if (rpc === 'merge_recipients') {
        for (const t of ['recipient_identities', 'channels', 'user_optouts', 'workflow_executions'])
          for (const o of T[t]) if (o.recipient_id === p.drop_id) o.recipient_id = p.keep_id
        T.recipients = T.recipients.filter((o) => o.id !== p.drop_id)
      }
      return out(200, null)
    }
    const t = u.pathname.split('/').pop()
    T[t] ??= []
    const select = u.searchParams.get('select') || '*'
    const garde = (o) => [...u.searchParams].every(([k, v]) => RESERVES.includes(k) || teste(o[k], v))
    let L
    if (q.method === 'POST') {
      const j = JSON.parse(corps)
      L = []
      for (const x of Array.isArray(j) ? j : [j]) {
        const o = { id: randomUUID(), created_at: new Date().toISOString(), ...DEFAUTS[t]?.(), ...x }
        const deja = conflit(t, o)
        if (deja && u.searchParams.has('on_conflict')) { Object.assign(deja, x); L.push(deja); continue }
        if (deja) return out(409, { code: '23505', message: 'duplicate key' })
        T[t].push(o); L.push(o)
      }
    } else if (q.method === 'PATCH') {
      L = T[t].filter(garde)
      const p = JSON.parse(corps)
      for (const o of L) if (conflit(t, { ...o, ...p }) && conflit(t, { ...o, ...p }) !== o) return out(409, { code: '23505', message: 'duplicate key' })
      for (const o of L) Object.assign(o, p)
    } else if (q.method === 'DELETE') {
      L = T[t].filter(garde)
      T[t] = T[t].filter((o) => !L.includes(o))
      if (t === 'recipients') for (const e of ['recipient_identities', 'user_optouts', 'channels'])
        T[e] = T[e].filter((o) => !L.some((x) => x.id === o.recipient_id))
    } else L = T[t].filter(garde)
    const total = L.length
    if (q.method === 'GET' && u.searchParams.has('limit')) {
      const debut = Number(u.searchParams.get('offset') || 0)
      L = L.slice(debut, debut + Number(u.searchParams.get('limit')))
    }
    L = L.map((o) => joindre(o, select))
    const h = { 'content-range': `${total ? `0-${total - 1}` : '*'}/${total}` }
    if ((q.headers.accept || '').includes('pgrst.object'))
      return L.length === 1 ? out(200, L[0], h) : out(406, { code: 'PGRST116', details: `The result contains ${L.length} rows`, message: 'x' })
    out(200, L, h)
  } catch (e) {
    console.error(q.method, q.url, e)
    out(500, { message: String(e) })
  }
}).listen(PORT, '127.0.0.1', () => console.log(`fausse base sur ${PORT}`))
