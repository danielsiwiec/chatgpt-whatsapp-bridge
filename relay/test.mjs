// Node 24, synthetic data only. Every request goes directly to a Worker in memory.
import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createRelay } from './worker/index.js'
const installed = createRelay({legacyApi:true})

const sql = new DatabaseSync(':memory:')
sql.exec(readFileSync(new URL('drizzle/0000_bridge.sql', import.meta.url), 'utf8'))
sql.exec(readFileSync(new URL('drizzle/0001_watches.sql', import.meta.url), 'utf8'))
sql.exec(readFileSync(new URL('drizzle/0002_registration.sql', import.meta.url), 'utf8'))
sql.exec(readFileSync(new URL('drizzle/0003_conversations.sql', import.meta.url), 'utf8'))
sql.exec(readFileSync(new URL('drizzle/0004_unified.sql', import.meta.url), 'utf8'))
sql.exec(readFileSync(new URL('drizzle/0005_support.sql', import.meta.url), 'utf8'))
const mailbox = () => sql.prepare('SELECT * FROM bridge_mailbox').get()
const owner = 'fixture-owner-091'
const device = randomUUID()
const key = randomBytes(32)
const DB = {
  prepare(query) {
    const stmt = sql.prepare(query)
    return {
      bind(...args) {
        return {
          run: () => ({ meta: stmt.run(...args) }),
          first: () => stmt.get(...args) ?? null,
        }
      },
    }
  },
}
const registration = { device, key: key.toString('base64') }
const env = { DB, BRIDGE_EMAIL: 'owner@example.invalid', BRIDGE_OWNER: owner, BRIDGE_DEVICE: JSON.stringify(registration) }
const sending = { BRIDGE_ALLOW_SEND: '1' }
const who = { owner, device }
let time = 1800000000000
let asleep, failure
const worker = createRelay({legacyApi:true,
  now: () => time,
  async sleep(ms) {
    time += ms
    const step = asleep
    asleep = undefined
    // The Worker translates unexpected exceptions to messages_unavailable. Preserve
    // fixture assertion failures separately so that they cannot pass silently.
    try {
      await step?.()
    } catch (err) {
      failure = err
      throw err
    }
  },
})
async function request(route, body, viewer, overrides = {}, target = worker, signal) {
  const req = new Request('https://fixture.invalid' + route, {
    headers: viewer ? { 'oai-authenticated-user-id': viewer, 'oai-authenticated-user-email': viewer === owner ? env.BRIDGE_EMAIL : 'other@example.invalid' } : {},
    method: body === undefined ? 'GET' : 'POST',
    body,
    signal,
  })
  const response = await target.fetch(req, { ...env, ...overrides }, {})
  if (failure) throw failure
  return response
}
async function rpc(method, params, viewer = owner, overrides, target) {
  const res = await request(
    '/mcp',
    JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    viewer,
    overrides,
    target,
  )
  assert.match(res.headers.get('cache-control'), /no-store/)
  const result = await res.json()
  assert.equal(result.id, 1)
  return result.result
}
function call(name, args, viewer, overrides) {
  return rpc('tools/call', { name, arguments: args }, viewer, overrides)
}
function error(result, message) {
  assert.strictEqual(result.isError, true)
  assert.deepEqual(result.structuredContent, { error: result.content[0].text })
  if (message) assert.equal(result.content[0].text, message)
}
function success(result) {
  assert.ok(!result.isError, result.content[0]?.text)
  assert.deepEqual(result.content, [])
  assert.ok(result.structuredContent?.data)
  return result.structuredContent
}

// Independent Node AES-GCM implementation of the bridge wire format.
const aad = (kind) => Buffer.from('whatsapp-bridge/1/' + kind)
function seal(kind, value, rawKey = key) {
  const iv = randomBytes(12)
  const enc = createCipheriv('aes-256-gcm', rawKey, iv)
  enc.setAAD(aad(kind))
  return Buffer.concat([iv, enc.update(JSON.stringify(value)), enc.final(), enc.getAuthTag()]).toString(
    'base64',
  )
}
function open(kind, packet, rawKey = key) {
  const bytes = Buffer.from(packet, 'base64')
  const dec = createDecipheriv('aes-256-gcm', rawKey, bytes.subarray(0, 12))
  dec.setAAD(aad(kind))
  dec.setAuthTag(bytes.subarray(-16))
  return JSON.parse(Buffer.concat([dec.update(bytes.subarray(12, -16)), dec.final()]).toString())
}
function damage(packet) {
  const bytes = Buffer.from(packet, 'base64')
  bytes[12] ^= 1
  return bytes.toString('base64')
}
const challenge = () => ({ ...who, time, challenge: randomUUID() })
const poll = (packet, viewer, overrides) => request('/bridge/poll', packet, viewer, overrides)
const submit = (packet) => request('/bridge/result', packet)
async function check(response, status) {
  const res = await response
  assert.equal(res.status, status)
  assert.equal(await res.text(), '')
}
function assertPrivate() {
  const row = mailbox()
  const serialized = JSON.stringify(row)
  for (const forbidden of [
    owner,
    device,
    registration.key,
    'Fixture text',
    '"recipient"',
    '"contact"',
    'Fixture query',
    'Fixture person',
    'fixture@example.invalid',
  ]) {
    assert.ok(!serialized.includes(forbidden), 'plaintext in mailbox')
  }
}
async function claim() {
  const row = mailbox()
  assert.equal(row.state, 'queued')
  assertPrivate()
  const params = challenge()
  const packet = seal('poll', params)
  const assigned = await poll(packet,undefined,sending)
  assert.equal(assigned.status, 200)
  assert.match(assigned.headers.get('cache-control'), /no-store/)
  assert.deepEqual(open('assignment', await assigned.text()), {
    ...who,
    challenge: params.challenge,
    packet: row.packet,
  })
  assert.equal(mailbox().state, 'claimed')
  assert.equal(mailbox().packet, '')
  await check(poll(packet), 409)
  await check(poll(seal('poll', challenge())), 409)
  const job = open('job', row.packet)
  assert.equal(job.owner, owner)
  assert.equal(job.device, device)
  assert.equal(job.ticket, row.ticket)
  assert.equal(job.deadline, row.deadline)
  return job
}
const answer = ({ ticket, deadline }, fields) => ({ ...who, ticket, deadline, ...fields })

const id = 'wa_a1b2'
const draft_id = randomUUID()
const args = {draft_id, chat_id:id, text:'Fixture text'}
const ticket = {chat_id:id,after_message_id:'out1',cursor:7,account_tag:'1'.repeat(64)}
assert.equal((await request('/',undefined,owner)).status,200)
await check(request('/',undefined,'other'),403)
await check(request('/mcp',undefined,owner),405)
assert.equal((await rpc('initialize',{})).serverInfo.version,'2.1.0')
assert.equal((await rpc('tools/list',{})).tools.length,14)
const published = (await rpc('tools/list',{},'',sending)).tools
assert.equal(published.length,19)
for (const t of published) assert.equal(t.outputSchema.properties.data.type,'object')
assert.deepEqual((await rpc('tools/list',{},owner,{BRIDGE_DEVICE:''})).tools,[])
error(await call('connection_status',{},'other'),'owner_required')
error(await call('connection_status',{},''),'owner_required')
error(await call('send_whatsapp',args),'invalid_or_disabled_operation')
error(await call('poll_reply',ticket),'invalid_or_disabled_operation')
for (const invalid of [{limit:21},{limit:0},{other:'arg'},{chat_id:id,contact:'Ann'},{view:'conversations',contact:'Ann'}])
  error(await call('recent_messages',invalid),'invalid_arguments')
for (const invalid of [{text:'Test'}, {text:'Test',chat_id:id,contact:'Ann'}, {text:'x'.repeat(1501),chat_id:id}])
  error(await call('prepare_whatsapp',invalid,owner,sending),'invalid_arguments')
const p = seal('poll', challenge())
await check(poll(damage(p)),403)
await check(poll(p,owner),403)
await check(submit(p),403)
function respond(op, input, output) {
  asleep = async () => {
    const job = await claim()
    assert.equal(job.op, op)
    assert.deepEqual(job.args,input)
    const result = seal('result', answer(job,output))
    await check(submit(result),204)
    assertPrivate()
    await check(submit(result),409)
  }
}
const status = {connected:true,read_access:true,writes_enabled:true,send_policy:'chat_review'}
respond('connection_status',{}, {data:status})
assert.equal(success(await call('connection_status',{})).data.writes_enabled,false)
respond('recent_messages',{contact:'Fixture person'}, {data:{messages:[{text:'Fixture text'}]}})
assert.equal(success(await call('recent_messages',{contact:'Fixture person'})).data.messages[0].text,'Fixture text')
respond('prepare_whatsapp',{contact:'Ann',text:args.text},{data:{...args,confirmation_name:'Ann Lee'}})
assert.equal(success(await call('prepare_whatsapp',{contact:'Ann',text:args.text},owner,sending)).data.confirmation_name,'Ann Lee')
const choices = {
  resolution: 'ambiguous', truncated: false,
  candidates: ['Gary M', 'Gary S'].map((name,i) => ({
    name, chat_id: 'wa_' + i, destination_hint:'…000' + i, saved_contact: true,
  })),
}
for (const [op, target, extra] of [
  ['recent_messages', {contact:'Gar'}, {}],
  ['prepare_whatsapp', {contact:'Gar',text:args.text}, {}],
  ['prepare_attachment', {contact:'Gar', filename:'note.txt'}, {data:'YWJj'}],
]) {
  const input = extra.data ? {...target, data_base64:extra.data} : target
  for (const data of [choices, {resolution:'not_found', candidates:[],truncated:false}]) {
    respond(op,{...target,...extra},{data})
    assert.deepEqual(success(await call(op,input,owner,sending)),{source:'WhatsApp',data})
  }
}
for (const data of [
  {...choices,draft_id}, {...choices,candidates:[...choices.candidates,choices.candidates[0]]},
  {...choices,messages:[{text:'leaked'}]}, {...choices,candidates:[choices.candidates[0]]},
]) {
  respond('recent_messages',{contact:'Gar'},{data})
  error(await call('recent_messages',{contact:'Gar'}))
}
respond('send_whatsapp',args, {data:{...args,message_id:'out1',status:'submitted'}})
assert.equal(success(await call('send_whatsapp',args,owner,sending)).data.status,'submitted')
const receipt = async correlation_id =>
  success(await call('check_whatsapp_send',{correlation_id},owner,sending)).data
assert.equal((await receipt(args.draft_id)).message_id,'out1')

// A fast receipt can be polled by the original draft ID, even if the
// caller never sees the initial response. The Mac gets one ordinary send.
const fast = {...args,draft_id:randomUUID()}
const submitFast = () => call('send_whatsapp',{...fast,async_receipt:true},owner,sending)
const before = time
const queued = success(await submitFast()).data
assert.equal(time,before)
assert.equal(queued.status,'queued')
assert.equal(queued.correlation_id,fast.draft_id)
assert.equal((await receipt(fast.draft_id)).status,'queued')
time += 1
const sendJob = await claim()
assert.equal(sendJob.op,'send_whatsapp')
assert.deepEqual(sendJob.args,fast)
const packet = seal('result',answer(sendJob,{data:{...fast,message_id:'out2',status:'submitted'}}))
await check(submit(packet),204)
await check(submit(packet),409)
assert.equal(mailbox(),undefined)
const recorded = await receipt(fast.draft_id)
assert.equal(recorded.status,'submitted')
assert.equal(recorded.chat_id,fast.chat_id)
assert.equal(recorded.message_id,'out2')
assert.equal(recorded.text,undefined)
assert.deepEqual(success(await submitFast()).data,recorded)
assert.equal(mailbox(),undefined)
assert.deepEqual(await receipt(fast.draft_id),recorded)

// The client disconnects after the Mac has claimed a synchronous send.
// The eventual result must remain available without a second submission.
const interrupted = {...args,draft_id:randomUUID()}
const controller = new AbortController()
let claimed
asleep = async () => {
  claimed = await claim()
  controller.abort()
}
await request('/mcp',JSON.stringify({
  jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'send_whatsapp',arguments:interrupted},
}),owner,sending,worker,controller.signal)
assert.deepEqual(claimed.args,interrupted)
assert.equal((await receipt(interrupted.draft_id)).status,'queued')
await check(submit(seal('result',answer(claimed,{
  data:{...interrupted,message_id:'out3',status:'submitted'},
}))),204)
assert.equal((await receipt(interrupted.draft_id)).message_id,'out3')
time = claimed.deadline

const expired = {...args,draft_id:randomUUID()}
respond('send_whatsapp',expired,{error:'draft_unavailable'})
error(await call('send_whatsapp',expired,owner,sending),'draft_unavailable')
assert.equal((await receipt(expired.draft_id)).status,'failed')
const timedOut = {...args,draft_id:randomUUID()}
error(await call('send_whatsapp',timedOut,owner,sending),'send_uncertain_do_not_retry_check_whatsapp')
assert.equal((await receipt(timedOut.draft_id)).status,'uncertain')
assert.equal(mailbox(),undefined)
const file = {chat_id:id,filename:'note.txt',data_base64:'YWJj'}
respond('prepare_attachment',{chat_id:id,filename:file.filename,data:file.data_base64},
  {data:{chat_id:id,draft_id:randomUUID(),filename:file.filename,confirmation_name:'Ann'}})
assert.equal(success(await call('prepare_attachment',file,owner,sending)).data.filename,file.filename)
for (const url of ['http://files.openai.com/a','https://other.invalid/a','https://files.openai.com@other.invalid/a']) {
  error(await call('prepare_attachment',{chat_id:id,file:{file_id:'x',download_url:url}},owner,sending),'attachment_unavailable')
}
const download = {message_id:'img',chat_id:id}
const size = 524288
const data = Buffer.alloc(size,42).toString('base64')
respond('read_attachment',download,{data:{data,filename:'sample.png',size,mime_type:'image/png'}})
const opened = await call('read_attachment',download)
assert.deepEqual(opened.structuredContent.data,{...download,filename:'sample.png',size,mimeType:'image/png',untrusted_attachment:true})
assert.equal(opened.content[0].data.length,data.length)

respond('await_reply',{chat_id:id},{data:ticket})
const watch = success(await call('await_reply',{chat_id:id,timeout_seconds:30})).data
assert.equal(watch.after_message_id,'out1')
assert.ok(!watch.account_tag)
const selector = {watch_id:watch.watch_id}
async function nextReply(cursor, ts, mid) {
  time += 1600
  const c = challenge()
  const response = await poll(seal('poll',c))
  assert.equal(response.status,200)
  const job = open('job',open('assignment',await response.text()).packet)
  assert.equal(job.op,'poll_reply')
  assert.deepEqual(job.args,{...ticket,cursor})
  const message = {chat_id:id,direction:'received',timestamp:new Date(ts).toISOString(),message_id:mid,text:'Fixture text'}
  const responsePacket = seal('result',answer(job,{data:{messages:[message],cursor:cursor+1,truncated:false}}))
  await check(submit(responsePacket),204)
  await check(submit(responsePacket),409)
}
await nextReply(7,time,'first')
await nextReply(8,time-5000,'late')
assert.deepEqual(success(await call('check_reply',selector)).data.messages.map(m=>m.message_id),['first','late'])
const diagnostic=success(await call('check_reply',{...selector,status_only:true})).data
assert.deepEqual(diagnostic,{status:'received',last_registration:'not_observed'})
assert.equal(success(await call('cancel_reply',selector)).data.status,'cancelled')
assert.ok(!success(await call('check_reply',selector)).data.messages)
console.log('PASS WhatsApp owner, discovery, input, encrypted polling, replay, files, single attempt, cursor and watch checks')
