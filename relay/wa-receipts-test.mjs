// Exercise the actual Worker helpers with synthetic authenticated results.
// No Mac, WhatsApp account, service credential or network is used.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runInNewContext } from 'node:vm'

const root = process.argv[2] || import.meta.dirname
const read = path => readFileSync(join(root, path), 'utf8')
const source = read('worker/index.js')
  .replace('export function createRelay', 'function createRelay')
  .replace('export default createRelay()', '')
const runtime = () => runInNewContext(source + '\n;({reserveWA,abandonWA,readWA,finishWA,config,open})', {
  Response, Request, URL, Headers, TextEncoder, TextDecoder, AbortController, crypto, btoa, atob,
})
const sql = new DatabaseSync(':memory:')
for (const name of readdirSync(join(root, 'drizzle')).filter(s => s.endsWith('.sql')).sort())
  sql.exec(read('drizzle/' + name))
const env = {
  DB: { prepare(query) {
    const stmt = sql.prepare(query)
    return { bind: (...values) => ({
      first: () => stmt.get(...values) ?? null, run: () => ({ meta: stmt.run(...values) }),
    }) }
  } },
  BRIDGE_EMAIL: 'owner@example.invalid', BRIDGE_OWNER: 'fixture-owner', BRIDGE_ALLOW_SEND: '1',
  BRIDGE_DEVICE: JSON.stringify({ device: randomUUID(), key: randomBytes(32).toString('base64') }),
}
let t = 1800000000000
const now = () => t
const api = runtime(), c = await api.config(env)
const reserve = (r, op = 'send_whatsapp') => api.reserveWA(env, op, r.args, r.ticket, r.deadline, now)
const readReceipt = r => api.readWA(env, r.args.draft_id, now)
const finish = (r, result) => api.finishWA(env, c, {
  ...c.bind, ticket: r.ticket, deadline: r.deadline, ...result,
}, now)
const newRequest = (async_receipt = true) => ({
  args: { async_receipt, chat_id: 'wa_fixture', draft_id: randomUUID(), text: 'private outgoing text' },
  ticket: randomUUID(), deadline: t + 18000,
})
const mailbox = () => sql.prepare('SELECT * FROM bridge_mailbox').get()
const insert = r => sql.prepare("INSERT INTO bridge_mailbox VALUES(1,?,?,'queued','encrypted')")
  .run(r.ticket, r.deadline)
const claim = () => sql.exec("UPDATE bridge_mailbox SET state='claimed',packet=''")
const resultFor = r => ({
  data: { ...r.args, message_id: 'outgoing.1', status: 'submitted', arbitrary: 'untrusted extra' },
})

const a = newRequest()
const contender = { ...a, ticket: randomUUID() }
const results = await Promise.all([reserve(a), reserve(contender)])
assert.equal(results.filter(Boolean).length, 1)
const winner = results[0] ? a : contender
assert.equal((await readReceipt(winner)).status, 'queued')
assert.equal(await api.readWA({ ...env, BRIDGE_OWNER: 'other' }, a.args.draft_id, now), null)
assert.equal(await api.readWA(env, randomUUID(), now), null)
insert(winner)
await api.abandonWA(env, winner.ticket)
assert.equal((await readReceipt(winner)).status, 'queued')
assert.equal(await finish(winner, resultFor(winner)), false)
claim()
for (const change of [{ ticket: randomUUID() }, { deadline: winner.deadline + 1 }, { device: randomUUID() }]) {
  assert.equal(await finish(winner, { ...resultFor(winner), ...change }), false)
  assert.equal((await readReceipt(winner)).status, 'queued')
}
t += 1000
assert.equal(await finish(winner, resultFor(winner)), true)
assert.equal(mailbox(), undefined)
assert.equal(await finish(winner, { error: 'draft_unavailable' }), false)
assert.equal(await reserve({ ...winner, ticket: randomUUID() }), false)
await api.abandonWA(env, winner.ticket)
const verified = await runtime().readWA(env, a.args.draft_id, now)
assert.deepEqual({ ...verified }, {
  status: 'submitted', correlation_id: a.args.draft_id, chat_id: a.args.chat_id,
  message_id: 'outgoing.1', queued_at: t - 1000, completed_at: t, expires_at: t - 1000 + 900000,
})
const row = sql.prepare('SELECT * FROM wa_receipts').get()
for (const privateField of [a.args.chat_id, a.args.draft_id, a.args.text, verified.message_id, c.bind.owner, c.bind.device])
  assert.ok(!JSON.stringify(row).includes(privateField))
const decoded = await api.open(c.key, 'wa-receipt', row.packet)
for (const extra of [a.args.text, 'untrusted extra'])
  assert.ok(!JSON.stringify(decoded).includes(extra))

const b = newRequest(false)
delete b.args.text
Object.assign(b.args, { filename: 'private.txt', sha256: 'a'.repeat(64) })
assert.equal(await reserve(b, 'send_attachment'), true)
insert(b)
claim()
assert.equal(await finish(b, resultFor(b)), false)
assert.equal(mailbox().state, 'claimed')
assert.equal((await readReceipt(b)).message_id, 'outgoing.1')
assert.ok(!JSON.stringify(await readReceipt(b)).includes(b.args.filename))
sql.exec('DELETE FROM bridge_mailbox')

const busy = newRequest()
assert.equal(await reserve(busy), true)
await api.abandonWA(env, busy.ticket)
assert.equal(await readReceipt(busy), null)
for (const [makeResult, status] of [
  [() => ({ error: 'recipient_changed' }), 'failed'],
  [() => ({ error: 'outcome_unknown' }), 'uncertain'],
  [r => ({ data: { ...resultFor(r).data, chat_id: 'wa_other' } }), 'uncertain'],
  [r => ({ data: { ...resultFor(r).data, draft_id: randomUUID() } }), 'uncertain'],
  [r => ({ data: { ...resultFor(r).data, message_id: '' } }), 'uncertain'],
]) {
  const r = newRequest()
  assert.equal(await reserve(r), true)
  insert(r)
  claim()
  assert.equal(await finish(r, makeResult(r)), true)
  const receipt = await readReceipt(r)
  assert.equal(receipt.status, status)
  assert.equal(receipt.message_id, undefined)
  assert.equal(receipt.reason, status === 'failed' ? 'recipient_changed' : undefined)
}
const timeout = newRequest()
assert.equal(await reserve(timeout), true)
insert(timeout)
claim()
t = timeout.deadline
assert.equal(await finish(timeout, resultFor(timeout)), false)
assert.equal((await readReceipt(timeout)).status, 'uncertain')
assert.equal(await reserve({ ...timeout, ticket: randomUUID(), deadline: now() + 18000 }), false)
t += 900000
assert.equal(await readReceipt(timeout), null)
assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM wa_receipts').get().n, 0)
console.log('PASS durable WhatsApp receipts, pinned destination, single submission, timeout, restart and expiry')
