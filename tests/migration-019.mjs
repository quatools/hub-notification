// Essai de la migration 019 et de la reprise Discord sur un vrai moteur Postgres en
// mémoire (PGlite, non installé ici : donner son chemin). Aucune base existante touchée.
// Usage : node tests/migration-019.mjs <…/node_modules/@electric-sql/pglite/dist/index.js>
import { readFileSync, readdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const { PGlite } = await import(pathToFileURL(process.argv[2]).href)
const racine = new URL('../supabase/', import.meta.url)
const sql = (f) => readFileSync(new URL(f, racine), 'utf8')
const db = new PGlite()
const q = async (t, p) => (await db.query(t, p)).rows
let n = 0, rates = 0
const ok = (nom, vrai) => { n++; if (!vrai) rates++; console.log(`${vrai ? 'ok   ' : 'ÉCHEC'} ${n} ${nom}`) }

// Le strict nécessaire de Supabase et du club, puis les vraies migrations.
await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (id uuid PRIMARY KEY);
  CREATE TABLE auth.identities (user_id uuid, provider text, provider_id text);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS 'SELECT NULL::uuid';
  CREATE TABLE public.clubs (id uuid PRIMARY KEY, name text, slug text);
  CREATE TABLE public.club_admins (id uuid, user_id uuid, club_id uuid, role text, is_active boolean);`)
for (const f of readdirSync(new URL('migrations/', racine)).sort()) await db.exec(sql(`migrations/${f}`))
await db.exec(sql('migrations/019_claim_app_identity.sql'))
ok('toutes les migrations passent, la 019 se rejoue', true)

const u = (k) => `00000000-0000-4000-8000-${String(k).padStart(12, '0')}`
const [MOI, AUTRE, R, L, LA, MIXTE] = [1, 2, 11, 12, 13, 14].map(u)
const D = '777', D2 = '778'
await db.exec(`
  SET search_path = notifications;
  INSERT INTO auth.users VALUES ('${MOI}'), ('${AUTRE}');
  INSERT INTO auth.identities VALUES ('${MOI}', 'discord', '${D2}');
  INSERT INTO events (id, app, slug, label, category, supported_channels, audiences) VALUES
    ('${u(21)}','app-a','a.1','A1','c','{email}','{member}'), ('${u(22)}','app-a','a.2','A2','c','{email}','{member}'),
    ('${u(23)}','app-b','b.1','B1','c','{email}','{member}'), ('${u(24)}','baas-esport','baas.essai','C','c','{email}','{member}');
  INSERT INTO channels (id, user_id, org_id, type, config) VALUES ('${u(31)}','${AUTRE}','${u(41)}','email','{}');
  INSERT INTO workflows (id, org_id, event_id, channel_id, created_by) VALUES
    ('${u(51)}','${u(41)}','${u(21)}','${u(31)}','${AUTRE}'), ('${u(52)}','${u(41)}','${u(22)}','${u(31)}','${AUTRE}'),
    ('${u(53)}','${u(41)}','${u(23)}','${u(31)}','${AUTRE}'), ('${u(54)}','${u(41)}','${u(24)}','${u(31)}','${AUTRE}');
  INSERT INTO recipients (id, auth_user_id, is_claimed, dnd_enabled) VALUES
    ('${R}',NULL,false,false), ('${L}',NULL,false,false), ('${LA}','${AUTRE}',true,false), ('${MIXTE}',NULL,false,false);
  INSERT INTO recipient_identities (recipient_id, kind, app, value, is_key) VALUES
    ('${R}','app','app-a','m1',true), ('${R}','discord','app-a','${D}',false), ('${R}','email','app-a','m@x.test',false),
    ('${L}','discord',NULL,'${D}',true), ('${LA}','app','app-a','pris',true),
    ('${MIXTE}','app','app-a','m2',true), ('${MIXTE}','app','app-b','b2',true);
  INSERT INTO user_optouts (recipient_id, workflow_id) VALUES ('${R}','${u(51)}'), ('${L}','${u(52)}'), ('${L}','${u(53)}'),
    ('${MIXTE}','${u(51)}'), ('${MIXTE}','${u(53)}');
  INSERT INTO workflow_executions (user_id, recipient_id, event_slug) VALUES
    ('${u(99)}','${R}','a.1'), ('${u(99)}','${MIXTE}','a.1'), ('${u(99)}','${MIXTE}','b.1');`)
const claim = async (qui, id, disc = null) => (await q('SELECT claim_app_identity($1,$2,$3,$4,$5,$6) AS r', [qui, 'app-a', id, 'Moi', 'M@X.test', disc]))[0].r
const photo = async () => JSON.stringify(await Promise.all(['recipients', 'recipient_identities', 'user_optouts', 'workflow_executions', 'recipient_moves'].map((t) =>
  q(`SELECT to_jsonb(t) - 'updated_at' AS l FROM ${t} t ORDER BY 1`))))

let avant = await photo()
ok("identité d'un autre compte : refusée, rien ne change", (await claim(MOI, 'pris')) === 'taken' && (await photo()) === avant)
await db.exec(`CREATE FUNCTION public.casse() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''panne''; END';
  CREATE TRIGGER casse BEFORE UPDATE ON recipient_identities FOR EACH ROW EXECUTE FUNCTION public.casse();`)
const echec = await claim(MOI, 'm1').then(() => false, () => true)
ok('échec en cours de route : aucun refus perdu, rien ne change', echec && (await photo()) === avant)
await db.exec('DROP TRIGGER casse ON recipient_identities')

ok('rattachement', (await claim(MOI, 'm1')) === 'ok')
const moi = (await q('SELECT id FROM recipients WHERE auth_user_id = $1', [MOI]))[0].id
const refus = async (id) => (await q('SELECT workflow_id FROM user_optouts WHERE recipient_id = $1 ORDER BY 1', [id])).map((x) => x.workflow_id).join()
ok("refus de la fiche et de l'ancienne clé Discord repris, pour cette app seulement", (await refus(moi)) === [u(51), u(52)].join())
ok("l'ancienne fiche garde ses refus et sa clé", (await refus(L)) === [u(52), u(53)].join() && (await q('SELECT 1 FROM recipient_identities WHERE recipient_id = $1', [L])).length === 1)
ok('fiche vidée retirée, déplacement noté', (await q('SELECT 1 FROM recipients WHERE id = $1', [R])).length === 0 && (await q('SELECT 1 FROM recipient_moves WHERE from_id = $1 AND to_id = $2', [R, moi])).length === 1)
avant = await photo()
ok('rejouer ne change rien', (await claim(MOI, 'm1')) === 'ok' && (await photo()) === avant)
await claim(MOI, 'm2')
ok("fiche de deux apps : l'autre app garde identité, historique et refus", (await refus(MIXTE)) === u(53)
  && (await q("SELECT 1 FROM workflow_executions WHERE recipient_id = $1 AND event_slug = 'b.1'", [MIXTE])).length === 1
  && (await q("SELECT 1 FROM recipient_identities WHERE recipient_id = $1 AND app = 'app-b'", [MIXTE])).length === 1
  && (await q("SELECT 1 FROM workflow_executions WHERE recipient_id = $1", [moi])).length === 2)
await db.exec(`INSERT INTO recipients (id) VALUES ('${u(19)}');
  INSERT INTO recipient_identities (recipient_id, kind, app, value, is_key) VALUES ('${u(19)}','email','app-a','m@x.test',true);
  DELETE FROM user_optouts WHERE recipient_id = '${moi}';
  INSERT INTO user_optouts (recipient_id, workflow_id) VALUES ('${u(19)}','${u(52)}'), ('${u(19)}','${u(53)}')`)
await claim(MOI, 'm4')
ok('refus posés par email seul repris, pour cette app seulement', (await refus(moi)) === u(52) && (await refus(u(19))) === [u(52), u(53)].join())
await db.exec(`INSERT INTO recipients (id, dnd_enabled) VALUES ('${u(15)}', true);
  INSERT INTO recipient_identities (recipient_id, kind, value, is_key) VALUES ('${u(15)}','discord','${D2}',true)`)
await claim(MOI, 'm3')
ok('« ne pas déranger » lié au Discord vérifié du compte : événements coupés', (await q('SELECT 1 FROM recipient_event_prefs WHERE recipient_id = $1 AND NOT is_enabled', [moi])).length === 2)
ok('fonction et table fermées aux navigateurs', (await q(`SELECT has_function_privilege('authenticated','notifications.claim_app_identity(uuid,text,text,text,text,text)','execute') f,
  has_table_privilege('authenticated','notifications.recipient_moves','select') t`)).every((x) => !x.f && !x.t))

const REP = 'reprises/discord_par_application/'
await db.exec(`INSERT INTO recipients (id) VALUES ('${u(16)}'), ('${u(17)}'), ('${u(18)}');
  INSERT INTO recipient_identities (recipient_id, kind, app, value, is_key) VALUES
    ('${u(16)}','discord',NULL,'801',true), ('${u(16)}','app','baas-esport','c1',true),
    ('${u(17)}','discord',NULL,'802',true), ('${u(18)}','discord',NULL,'803',true), ('${u(18)}','app','app-b','c3',true);
  INSERT INTO user_optouts (recipient_id, workflow_id) VALUES ('${u(17)}','${u(54)}')`)
const clubs = () => q("SELECT value FROM recipient_identities WHERE kind = 'discord' AND app IS NOT NULL AND is_key ORDER BY 1")
avant = await photo()
const compte = (await db.exec(sql(REP + '1_comptage.sql'))).flatMap((x) => x.rows)
const ligne = compte.find((x) => x.app === 'baas-esport')
ok('comptage : lecture seule, deux clés à ajouter, une avec refus', (await photo()) === avant && Number(ligne.a_ajouter) === 2 && Number(ligne.dont_avec_refus) === 1)
await db.exec(sql(REP + '2_reprise.sql'))
ok("reprise : le club seulement, pas les autres apps", (await clubs()).map((x) => x.value).join() === '801,802')
const apres = await photo()
await db.exec(sql(REP + '2_reprise.sql'))
ok('reprise rejouée : rien de plus', (await photo()) === apres)
await db.exec(sql(REP + '3_retour_arriere.sql'))
ok("retour arrière : état d'origine", (await photo()) === avant)
await db.exec(sql(REP + '2_reprise.sql'))
ok('reprise possible après un retour arrière', (await clubs()).length === 2)

avant = await photo()
await db.exec(sql('migrations/019_claim_app_identity.sql'))
ok('019 rejouée sur une base remplie : aucune donnée changée', (await photo()) === avant)

console.log(`\n${n - rates}/${n} contrôles réussis`)
process.exit(rates ? 1 : 0)
