// Run in Node 24 with an in-memory database and a closed, synthetic fetch.
import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runInNewContext } from 'node:vm'

const root = process.argv[2] || import.meta.dirname
const file = (name) => readFileSync(join(root, name), 'utf8')
let source = file('worker/index.js')
const sql = new DatabaseSync(':memory:')
for (const name of readdirSync(join(root, 'drizzle')).filter((f) => f.endsWith('.sql')).sort())
  sql.exec(file('drizzle/' + name))
const owner = 'fixture-owner', device = randomUUID(), key = randomBytes(32)
const env = {
  BRIDGE_EMAIL: 'owner@example.invalid', BRIDGE_OWNER: owner,
  BRIDGE_DEVICE: JSON.stringify({ device, key: key.toString('base64') }),
  DB: { prepare(query) {
    const stmt = sql.prepare(query)
    return { bind: (...values) => ({
      first: () => stmt.get(...values) ?? null, run: () => ({ meta: stmt.run(...values) }),
    }) }
  } },
}
let t = 1800000000000, mode = 200
const now = () => t
const watch_id = randomUUID()
const watch = {
  status: 'pending', watch_id, expires_at: t + 600000,
  messages: [{ timestamp: new Date(t).toISOString(), text: 'private reply' }],
}
const callback = 'https://connectors.api.openai.com/webhook/mcp-events/' + randomUUID()
const secret = () => 'whsec_' + randomBytes(32).toString('base64')
const delivery = { mode: 'webhook', url: callback, secret: secret() }
const params = { name: 'reply.received', arguments: { watch_id }, delivery, cursor: null }
const sent = [], attempts = []
async function fakeFetch(url, options) {
  attempts.push(url)
  const event = JSON.parse(options.body)
  sent.push({ url, ...options, event })
  if (mode === 'timeout') return new Promise((_, reject) => options.signal.addEventListener('abort', reject))
  if (mode === 'bad') return Response.json({ challenge: randomUUID() })
  if (mode === 'offline') throw Error('unreachable')
  return Response.json({ challenge: event.challenge }, { status: mode })
}
function runtime({ realWatches = false } = {}) {
  const js = source.replace('export function createRelay', 'function createRelay')
    .replace('export default createRelay()', '')
  const setup = realWatches ? '' : 'watchStatus = mockWatch;'
  return runInNewContext(js + '\n' + setup + '({eventRPC,processEvents,createRelay,config,seal,open})', {
    Response, Request, URL, Headers, TextEncoder, TextDecoder, AbortController, crypto,
    btoa, atob, fetch: fakeFetch, setTimeout: (f) => setTimeout(f, 50), clearTimeout,
    mockWatch: async (_env, id) => id === watch_id ? watch : null,
  })
}
let api = runtime()
const rpc = async (method, p) => (await api.eventRPC({ jsonrpc: '2.0', id: 9,
  method: 'events/' + method, params: p }, env, now)).json()
const subscribe = (changes = {}) => rpc('subscribe', { ...params, ...changes })
const processOne = (current = env) => api.processEvents(current, now)
const rows = () => sql.prepare('SELECT * FROM reply_subscriptions').all()
const stop = () => rpc('unsubscribe', { ...params, delivery: { mode: 'webhook', url: callback } })
function verify(request, id, ...secrets) {
  assert.equal(request.url, callback)
  assert.equal(request.method, 'POST')
  assert.equal(request.redirect, 'manual')
  assert.equal(request.credentials, 'omit')
  const h = request.headers
  assert.equal(h['X-MCP-Subscription-Id'], id)
  assert.equal(h['Content-Type'], 'application/json')
  const actual = secrets.map((s) => 'v1,' + createHmac('sha256', Buffer.from(s.slice(6), 'base64'))
    .update(h['webhook-id'] + '.' + h['webhook-timestamp'] + '.' + request.body).digest('base64'))
  assert.equal(h['webhook-signature'], actual.join(' '))
}

const schemas = (await rpc('list')).result.events
assert.deepEqual(schemas.map(s => s.name).sort(), ['conversation.reply', 'reply.received'])
const schema = schemas.find(s => s.name === params.name)
assert.deepEqual(schema.delivery, ['webhook'])
assert.equal(schema.name, params.name)
assert.deepEqual(schema.inputSchema, schema.payloadSchema)
assert.deepEqual(schema.payloadSchema.required, ['watch_id'])
const unauthorized = new Request('https://fixture.invalid/mcp', { method: 'POST',
  headers: { 'oai-authenticated-user-id': 'different-owner' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/subscribe', params }) })
assert.equal((await api.createRelay({ legacyApi:true, now }).fetch(unauthorized, env)).status, 403)
for (const url of [
  'http://chatgpt.com/x', 'https://chatgpt.com.evil.invalid/x', 'https://chatgpt.com@127.0.0.1/',
  'https://api.openai.com:9999/x', 'https://sub.chatgpt.com/', 'https://chatgpt.com/path#fragment',
  'https://127.0.0.1/', 'https://[::1]/', 'https://chatgpt.com\\@private/path', 'https://user@chatgpt.com/',
  'https://connectors.api.openai.com.evil.invalid/', 'https://evilconnectors.api.openai.com/',
  'https://sub.connectors.api.openai.com/', 'https://connectors.api.openai.com./',
  'https://connectors.api.openai.com:8443/', 'https://connectors.api.openai.com@other.invalid/',
  'https://%63onnectors.api.openai.com/', 'https://connectors.api.openai.com/../rewrite',
  'https://connectors.api.openai.com/\tcontrol', 'https://connectors.api.openai.com/#fragment',
]) {
  assert.equal((await subscribe({ delivery: { ...delivery, url } })).error.code, -32015)
}
for (const value of ['', 'whsec_AA==', 'whsec_' + randomBytes(65).toString('base64'), 'whsec_' + '!'.repeat(44)])
  assert.equal((await subscribe({ delivery: { ...delivery, secret: value } })).error.code, -32602)
for (const args of [{ name: 'wrong' }, { arguments: {} }, { arguments: { watch_id, extra: 1 } },
  { arguments: { watch_id: randomUUID() } }, { ttlMs: -1 }, { cursor: 'stale' }])
  assert.equal((await subscribe(args)).error.code, -32602)
assert.equal(attempts.length, 0)
for (mode of ['bad', 302, 'timeout', 'offline', 500]) {
  const error = (await subscribe()).error
  assert.equal(error.code, -32015)
  assert.equal(error.data.reason, mode === 'timeout' ? 'timeout' : 'challenge_failed')
  assert.equal(rows().length, 0)
}
mode = 200
const subscribed = (await subscribe({ ttlMs: 50000 })).result
const { id } = subscribed
assert.deepEqual(subscribed, { id, cursor: null, refreshBefore: new Date(t + 50000).toISOString(), truncated: false })
const verification = sent.at(-1)
verify(verification, id, delivery.secret)
assert.equal(verification.event.type, 'verification')
assert.equal(Object.hasOwn(verification.event, 'data'), false)
for (const val of [delivery.url, delivery.secret, watch_id, 'private reply', owner, device])
  assert.equal(JSON.stringify(rows()).includes(val), false)
const count = sent.length
await processOne()
assert.equal(sent.length, count)
api = runtime()
const next = { ...delivery, secret: secret() }
assert.equal((await subscribe({ delivery: next, ttlMs: null })).result.id, id)
assert.equal(rows().length, 1)
assert.equal(sent.length, count)
// A single reply should wake the subscriber without a coalescing delay.
t += 1000
watch.first_received_at = t
watch.messages[0].timestamp = new Date(t).toISOString()
watch.status = 'received'
mode = 503
await Promise.all([processOne(), processOne()])
assert.equal(sent.length, count + 1)
const first = sent.at(-1)
verify(first, id, next.secret, delivery.secret)
assert.deepEqual(first.event, { eventId: first.headers['webhook-id'], name: params.name,
  timestamp: watch.messages[0].timestamp, data: { watch_id }, cursor: null })
await processOne()
assert.equal(sent.length, count + 1)
mode = 200
t += 3000
await processOne()
assert.equal(sent.length, count + 2)
assert.equal(first.body, sent.at(-1).body)
assert.notEqual(first.headers['webhook-signature'], sent.at(-1).headers['webhook-signature'])
verify(sent.at(-1), id, next.secret, delivery.secret)
await subscribe()
await processOne()
assert.equal(sent.length, count + 2)
assert.deepEqual((await stop()).result, {})
assert.deepEqual((await stop()).result, {})
assert.equal(rows().length, 0)

for (mode of [410, 413, 301, 'offline']) {
  const failure = mode
  mode = 200
  await subscribe()
  mode = failure
  const n = sent.length
  for (let i = 0; i < 7; i++) {
    await processOne()
    t += 20000
  }
  assert.equal(sent.length - n, mode === 'offline' ? 5 : 1)
  await stop()
}
mode = 200
for (const kind of ['expired', 'cancelled', 'failed', 'tampered', 'revoked', 'unsubscribed']) {
  watch.status = 'received'
  watch.expires_at = t + 100000
  await subscribe({ ttlMs: 5000 })
  const n = sent.length
  if (kind === 'expired') t += 5100
  if (['cancelled', 'failed'].includes(kind)) watch.status = kind
  if (kind === 'tampered') sql.exec("UPDATE reply_subscriptions SET packet='bad'")
  if (kind === 'unsubscribed') await stop()
  await processOne(kind === 'revoked' ? { ...env, BRIDGE_OWNER: 'new-owner' } : env)
  assert.equal(sent.length, n)
  assert.equal(rows().length, 0)
}
assert.equal(sent.length, attempts.length)
console.log('PASS scoped reply events, signed challenge, rotation, encrypted state, callback safety, retries and cancellation')
