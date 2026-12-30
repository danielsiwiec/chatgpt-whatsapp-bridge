// Node 24. Exercise the real MCP and encrypted device routes, with disposable
// credentials, a synthetic Mac, in-memory migrations and no external requests.
import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runInNewContext } from 'node:vm'

const root = process.argv[2] || import.meta.dirname
const read = name => readFileSync(join(root, name), 'utf8')
const source = read('worker/index.js')
  .replace('export function createRelay', 'function createRelay')
  .replace('export default createRelay()', '')
const whatsapp = source.includes('send_whatsapp')
const sql = new DatabaseSync(':memory:')
sql.exec('PRAGMA foreign_keys=ON')
for (const name of readdirSync(join(root, 'drizzle')).filter(f => f.endsWith('.sql')).sort())
  sql.exec(read('drizzle/' + name))
const prefix = 'bridge'
const DB = {
  prepare(query) {
    const stmt = sql.prepare(query)
    const bind = (...values) => ({
      first: () => stmt.get(...values) ?? null,
      all: () => ({ results: stmt.all(...values) }),
      run: () => ({ meta: stmt.run(...values) }),
    })
    return { bind, ...bind() }
  },
  batch(statements) {
    sql.exec('BEGIN')
    try {
      const results = statements.map(s => s.run())
      sql.exec('COMMIT')
      return results
    } catch (err) {
      sql.exec('ROLLBACK')
      throw err
    }
  },
}
const owner = 'fixture-owner', device = randomUUID()
const credentials = JSON.stringify({ device, key: randomBytes(32).toString('base64') })
const env = { DB, BRIDGE_OWNER: owner, BRIDGE_DEVICE: credentials, ...(whatsapp && { BRIDGE_EMAIL: 'owner@example.invalid' }) }
const live = whatsapp ? { chat_id: 'wa_fixture' } : { chat_id: 7, service: 'sms' }
const background = whatsapp ? { chat_id: 'wa_background' } : { chat_id: 7, service: 'imessage' }
const anchor = whatsapp ? { after_message_id: 'message.100' } : { after_id: 100 }
const account_tag = randomBytes(32).toString('hex')
const events = [], tasks = []
const ctx = { waitUntil: p => tasks.push(p) }
async function drain() {
  while (tasks.length) await Promise.all(tasks.splice(0))
}
let t = 1800000000000, mode = 200, held, pin, duringWait
const now = () => t
async function fakeFetch(url, options) {
  const event = JSON.parse(options.body)
  const responseStatus = mode
  events.push({ url, ...options, event })
  if (held && event.eventId) {
    held.started.resolve()
    await held.release.promise
  }
  return Response.json({ challenge: event.challenge }, { status: responseStatus })
}
function verify(request, receiver, id) {
  const { headers, body } = request
  assert.equal(request.url, receiver.url)
  assert.equal(request.method, 'POST')
  assert.equal(request.redirect, 'manual')
  assert.equal(request.credentials, 'omit')
  assert.equal(headers['X-MCP-Subscription-Id'], id)
  const mac = createHmac('sha256', Buffer.from(receiver.secret.slice(6), 'base64'))
    .update(headers['webhook-id'] + '.' + headers['webhook-timestamp'] + '.' + body)
    .digest('base64')
  assert.equal(headers['webhook-signature'], 'v1,' + mac)
}
function runtime() {
  return runInNewContext(source + '\n;({createRelay,config,seal,open,dispatchConversation})', {
    Request, Response, Headers, URL, TextEncoder, TextDecoder, AbortController,
    crypto, btoa, atob, setTimeout, clearTimeout, fetch: fakeFetch,
  })
}
let api = runtime(), relay = api.createRelay({ legacyApi:true, now, sleep })
const c = await api.config(env)
const post = (path, body, headers) => relay.fetch(
  new Request('https://fixture.invalid' + path, { method: 'POST', body, headers }), env, ctx)
const devicePost = async (kind, data) => post('/' + prefix + '/' + kind,
  await api.seal(c.key, kind, { ...c.bind, ...data }))
async function poll() {
  const challenge = randomUUID()
  const response = await devicePost('poll', { time: ++t, challenge })
  assert.equal(response.status, 200, 'expected an encrypted device assignment')
  const assignment = await api.open(c.key, 'assignment', await response.text())
  assert.equal(assignment.challenge, challenge)
  return api.open(c.key, 'job', assignment.packet)
}
const finish = async ({ ticket, deadline }, result) =>
  (await devicePost('result', { ticket, deadline, ...result })).status
// The first exchange pins an existing conversation using the regular mailbox.
// Subsequent arrivals go through the independent stream collection queue.
async function sleep(ms) {
  t += ms
  if (duringWait) {
    const work = duringWait
    duringWait = null
    await work()
  }
  if (!pin || !sql.prepare("SELECT 1 FROM " + prefix + "_mailbox WHERE state='queued'").get()) return
  const job = await poll()
  const target = pin
  pin = null
  assert.equal(job.op, 'await_reply')
  assert.deepEqual({ ...job.args }, {
    ...target, ...(target === live ? { from_now: true } : { ...anchor, ...(whatsapp && { arrival_order: true }) }),
    ...(!whatsapp && { wait_ms: 0 }),
  })
  const data = whatsapp
    ? { ...target, ...anchor, account_tag, cursor: 100, from_now: true }
    : { messages: [], truncated: false, anchor_id: 100 }
  assert.equal(await finish(job, { data }), 204)
}
async function rpc(method, params = {}) {
  const response = await post('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }), {
    'content-type': 'application/json', 'oai-authenticated-user-id': owner,
    ...(whatsapp && { 'oai-authenticated-user-email': env.BRIDGE_EMAIL }),
  })
  assert.equal(response.status, 200, method)
  return response.json()
}
async function call(name, args, error) {
  const { result } = await rpc('tools/call', { name, arguments: args })
  assert.equal(result.isError, !!error, name + ' ' + JSON.stringify(result.structuredContent))
  if (error) return assert.equal(result.structuredContent.error, error)
  assert.deepEqual(result.content, [])
  return result.structuredContent.data
}
const start = async target => {
  pin = target
  const data = await call('subscribe_conversation', target === live
    ? { ...target, live_support: true } : { ...target, ...anchor })
  assert.equal(pin, null)
  return data
}
const pending = (opts, error) => call('pending_replies', { ...live, ...opts }, error)
const status = () => pending({ status_only: true })
const ack = (cursor, error) => call('acknowledge_replies', { ...live, cursor }, error)
const name = 'conversation.reply'
const receiver = () => ({
  mode: 'webhook', url: 'https://connectors.api.openai.com/webhook/mcp-events/' + randomUUID(),
  secret: 'whsec_' + randomBytes(32).toString('base64'),
})
const register = delivery => rpc('events/subscribe', { name, arguments: live, delivery })
const stream = gen => sql.prepare('SELECT * FROM conversation_streams WHERE generation=?').get(gen)
const batches = gen => sql.prepare('SELECT * FROM reply_batches WHERE generation=? ORDER BY seq').all(gen)
const message = (id, age) => {
  const text = 'private reply number ' + id, date = new Date(t - age).toISOString()
  return whatsapp
    ? { ...live, message_id: 'message.' + id, direction: 'received', timestamp: date, text }
    : { ...live, id, from_me: false, sent_at: date, text }
}
async function collect(position) {
  const job = await poll()
  assert.equal(job.op, whatsapp ? 'poll_reply' : 'await_reply')
  assert.deepEqual({ ...job.args }, whatsapp
    ? { ...live, ...anchor, from_now: true, cursor: position, account_tag }
    : { ...live, after_id: position, wait_ms: 0 })
  return job
}
const page = (start, messages, truncated = false) => ({
  data: { messages, truncated, ...(whatsapp ? { cursor: start + messages.length } : { anchor_id: start }) },
})

const schema = (await rpc('events/list')).result.events.find(e => e.name === name)
assert.deepEqual(schema.inputSchema.required, ['chat_id'])
assert.deepEqual(schema.delivery, ['webhook'])
const old = receiver(), replacement = receiver()
assert.equal((await register(old)).error.data.reason, 'inactive_conversation')
const idle = await start(background)
await call('pending_replies', { ...background, wait_seconds: 15 }, 'enable_live_support_for_bounded_wait')
const active = await start(live), gen = active.subscription_id
assert.ok(active.live_support)
assert.equal(active.fallback_seconds, 20)
assert.notEqual(gen, idle.subscription_id)
assert.equal((await call('subscribe_conversation', live)).subscription_id, gen)
await pending({ wait_seconds: 14 }, 'invalid_arguments')
await pending({ wait_seconds: 31 }, 'invalid_arguments')
const before = t
assert.deepEqual((await pending({ wait_seconds: 15 })).messages, [])
assert.equal(t - before, 15000)

// A failed replacement leaves the verified callback intact. Neither
// registration retries nor an old unsubscribe can invalidate its successor.
const original = (await register(old)).result
verify(events.at(-1), old, original.id)
assert.equal(events.at(-1).event.type, 'verification')
const saved = stream(gen).callback
mode = 503
const failure = (await register(replacement)).error.data
assert.equal(failure.reason, 'callback_5xx')
assert.equal(failure.retryable, true)
assert.ok(failure.action)
assert.equal(stream(gen).callback, saved)
assert.equal((await status()).last_registration, failure.reason)
assert.equal((await status()).webhook_active, true)
mode = 200
const registered = (await register(replacement)).result
verify(events.at(-1), replacement, registered.id)
const n = events.length
assert.equal((await register(replacement)).result.id, registered.id)
assert.equal(events.length, n)
await rpc('events/unsubscribe', { name, arguments: live, delivery: { mode: 'webhook', url: old.url } })
assert.equal((await status()).webhook_active, true)

// Although the older background conversation is due, live work goes first.
// A slow HTTP receiver must not block collection of the next two replies.
const first = await collect(100), one = message(101, 1000)
const firstPage = page(100, [one], true)
held = { started: Promise.withResolvers(), release: Promise.withResolvers() }
const detected = t
assert.equal(await finish(first, firstPage), 204)
await held.started.promise
assert.equal(await finish(first, firstPage), 409)
const sent = events.at(-1), cursor = sent.event.cursor
verify(sent, replacement, registered.id)
assert.deepEqual(sent.event, { name, eventId: sent.headers['webhook-id'], cursor,
  timestamp: new Date(detected).toISOString(), data: { subscription_id: gen, cursor, detected_at: detected } })
const next = await collect(101)
const pair = [message(102, 5000), message(103, 60000)]
assert.equal(await finish(next, page(101, pair)), 204)
assert.equal(batches(gen).length, 2)
assert.equal(events.length, n + 1)
const encrypted = JSON.stringify([stream(gen), batches(gen)])
for (const value of [owner, device, replacement.url, replacement.secret, one.text, pair[1].text, account_tag])
  assert.ok(!encrypted.includes(value))
// A live callback can notify the next page after acceptance, before
// the first page is acknowledged. The second callback needs a retry.
mode = 503
held.release.resolve()
held = null
await drain()
assert.equal(events.length, n + 2)
assert.equal(events.at(-1).event.cursor, batches(gen)[1].cursor)

// A restart or an accepted webhook does not consume anything. Only a
// fetched head may be acknowledged, and two acknowledgements advance once.
api = runtime()
relay = api.createRelay({ legacyApi:true, now, sleep })
const unfetched = 'fetch_pending_batch_before_acknowledging_its_exact_cursor'
assert.equal((await status()).pending, true)
await ack(cursor, unfetched)
await ack(batches(gen)[1].cursor, unfetched)
const started = ++t
t += 400
const head = await pending({ task_started_at: started })
assert.deepEqual(head.messages, [one])
assert.equal(head.cursor, cursor)
assert.equal(head.more_pending, true)
assert.equal(head.timing.detected_at, detected)
assert.equal(head.timing.webhook_sent_at, detected)
assert.ok(head.timing.webhook_accepted_at >= detected)
assert.equal(head.timing.task_started_at, started)
assert.equal(head.timing.first_fetch_at, t)
assert.equal(head.timing.detection_to_webhook_ms, 0)
assert.equal(head.timing.acceptance_to_task_ms, started - head.timing.webhook_accepted_at)
assert.equal(head.timing.acceptance_to_fetch_ms, t - head.timing.webhook_accepted_at)
assert.deepEqual((await pending()).messages, [one])
mode = 503
const concurrent = await Promise.all([ack(cursor), ack(cursor)])
assert.deepEqual(concurrent.map(v => v.repeated).sort(), [false, true])
assert.ok(concurrent.every(v => v.more_pending))
await drain()
assert.equal(batches(gen)[0].packet, null)
assert.equal(events.length, n + 2)
const failed = events.at(-1)
mode = 200
t += 2000
await Promise.all([api.dispatchConversation(env, now, gen), api.dispatchConversation(env, now, gen)])
assert.equal(events.length, n + 3)
assert.equal(events.at(-1).body, failed.body)
verify(events.at(-1), replacement, registered.id)
const tail = await pending()
assert.deepEqual(tail.messages, pair)
assert.equal(tail.cursor, failed.event.cursor)
assert.equal(tail.more_pending, false)
assert.equal(tail.timing.webhook_attempts, 2)
assert.equal((await ack(cursor)).repeated, true)
assert.equal((await pending()).cursor, tail.cursor)
assert.equal((await ack(tail.cursor)).more_pending, false)
assert.equal((await status()).pending, false)

// An expired claim cannot advance the source. A cancelled generation's
// late result or replayed cursor cannot mutate a newly created stream.
const late = await collect(103), newPage = page(103, [message(104, 90000)])
t = late.deadline
assert.equal(await finish(late, newPage), 409)
const resumed = await collect(103)
// Fail between the batch insert and checkpoint update. The whole operation
// must roll back, so a retry can be collected from exactly the same position.
const previous = stream(gen).packet
sql.exec(`CREATE TEMP TRIGGER fail_checkpoint BEFORE UPDATE OF packet ON conversation_streams
          BEGIN SELECT RAISE(ABORT,'fixture checkpoint failure'); END`)
assert.notEqual(await finish(resumed, newPage), 204)
sql.exec('DROP TRIGGER fail_checkpoint')
assert.equal(stream(gen).packet, previous)
assert.equal(batches(gen).length, 2)
const waiting = t
duringWait = async () => assert.equal(await finish(resumed, newPage), 204)
assert.deepEqual((await pending({ wait_seconds: 30 })).messages, newPage.data.messages)
assert.ok(t - waiting < 3000)
await drain()
assert.equal(batches(gen).length, 3)
t += 1000
const inFlight = await collect(104)
for (let i = 0; i < 2; i++)
  assert.equal((await call('unsubscribe_conversation', live)).status, 'cancelled')
assert.equal(stream(gen), undefined)
assert.deepEqual(batches(gen), [])
assert.ok(stream(idle.subscription_id))
const fresh = await start(live)
assert.notEqual(fresh.subscription_id, gen)
assert.equal(await finish(inFlight, page(104, [message(105, 0)])), 409)
await ack(cursor, unfetched)
assert.equal((await status()).pending, false)
assert.equal((await status()).webhook_active, false)
// A permanent callback rejection must preserve the page and make a
// replacement at the same URL verify again. Failures carry recovery hints.
const bad = await rpc('events/subscribe', { name, arguments:live, delivery:replacement, cursor:randomUUID() })
assert.equal(bad.error.data.reason,'unsupported_cursor')
assert.ok(bad.error.data.action)
mode = 200
const checked = await register(replacement)
assert.ok(checked.result.id)
mode = 403
const nextLease = await collect(100)
assert.equal(await finish(nextLease,page(100,[message(101,20)])),204)
await drain()
assert.equal((await status()).webhook_active,false)
assert.equal((await status()).pending,true)
assert.equal((await status()).last_registration,'callback_4xx')
const retryCursor = (await pending()).cursor
mode = 200
assert.equal((await register(replacement)).result.id,checked.result.id)
assert.equal(events.at(-1).event.type,'verification')
await api.dispatchConversation(env,now,fresh.subscription_id)
assert.equal(events.at(-1).event.cursor,retryCursor)
assert.equal((await ack(retryCursor)).more_pending,false)
assert.equal((await status()).pending,false)
assert.equal((await status()).last_acknowledged.fetch_to_ack_ms,0)
await drain()
sql.close()
console.log('PASS persistent streams, priority, webhook replacement, retries, timings, ordered arrivals, acknowledgement races and cancellation')
