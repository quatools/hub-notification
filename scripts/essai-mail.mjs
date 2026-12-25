// Envoie un vrai message à un faux serveur de mail local, avec le code du Hub.
// Lancer : node scripts/essai-mail.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import net from 'node:net'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const SRC = new URL('../src/', import.meta.url)
registerHooks({
  resolve(nom, ctx, suite) {
    if (nom.startsWith('@/') || (nom.startsWith('.') && ctx.parentURL?.startsWith(SRC.href))) {
      const but = nom.startsWith('@/') ? new URL(nom.slice(2), SRC) : new URL(nom, ctx.parentURL)
      for (const fin of ['', '.ts', '/index.ts']) {
        const p = fileURLToPath(but.href + fin)
        if (p.endsWith('.ts') && existsSync(p)) return { url: pathToFileURL(p).href, shortCircuit: true }
      }
    }
    return suite(nom, ctx)
  },
  load(url, ctx, suite) {
    if (!url.startsWith(SRC.href)) return suite(url, ctx)
    const options = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
    const source = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: options }).outputText
    return { format: 'module', source, shortCircuit: true }
  },
})

const recus = []
const serveur = net.createServer((s) => {
  let corps = null, reste = ''
  const m = { rcpt: [] }
  s.write('220 essai\r\n')
  s.on('data', (d) => {
    reste += d
    for (let i; (i = reste.indexOf('\r\n')) >= 0; ) {
      const l = reste.slice(0, i)
      reste = reste.slice(i + 2)
      if (corps) {
        if (l === '.') { m.texte = corps.join('\n'); recus.push(m); corps = null; s.write('250 ok\r\n') } else corps.push(l)
      } else if (/^EHLO/i.test(l)) s.write('250-essai\r\n250 AUTH PLAIN\r\n')
      else if (/^AUTH/i.test(l)) s.write('235 ok\r\n')
      else if (/^MAIL/i.test(l)) { m.de = l; s.write('250 ok\r\n') }
      else if (/^RCPT/i.test(l)) { m.rcpt.push(l); s.write('250 ok\r\n') }
      else if (/^DATA/i.test(l)) { corps = []; s.write('354 vas-y\r\n') }
      else if (/^QUIT/i.test(l)) s.end('221 fin\r\n')
      else s.write('250 ok\r\n')
    }
  })
  s.on('error', () => {})
})
await new Promise((r) => serveur.listen(0, '127.0.0.1', r))
Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(serveur.address().port), SMTP_USER: 'essai', SMTP_PASS: 'essai', SMTP_FROM: 'Hub <hub@exemple.test>' })
const { dispatchEmail } = await import('../src/lib/dispatchers/email.ts')
const r = await dispatchEmail({
  config: { email: 'camille@exemple.test' },
  event: { label: 'Inscription', description: 'Un essai', category: 'essai' },
  payload: { prenom: 'Zoé' },
  step: { subject: 'Bienvenue {{prenom}}', body: '<p>Bonjour {{prenom}}</p>' },
  sender: { name: 'Club "Été"', replyTo: 'club@exemple.test' },
  unsubUrl: 'https://exemple.test/stop?t=1',
})
assert.deepEqual(r, { success: true })
const [m] = recus
assert.equal(recus.length, 1)
assert.match(m.de, /<hub@exemple\.test>/)
assert.equal(m.rcpt.length, 1)
assert.match(m.rcpt[0], /<camille@exemple\.test>/)
for (const attendu of [/^Reply-To: club@exemple\.test/m, /^List-Unsubscribe: <https:\/\/exemple\.test\/stop\?t=1>/m, /^List-Unsubscribe-Post: List-Unsubscribe=One-Click/m, /^Content-Type: text\/html/m, /^Subject: =\?UTF-8\?/m, /^From: .*<hub@exemple\.test>/m]) assert.match(m.texte, attendu)
console.log('Mail reçu en entier : tout est bon')
serveur.close()
process.exit(0)
