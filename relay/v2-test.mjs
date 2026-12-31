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
env.BRIDGE_ALLOW_SEND='1'
if (!whatsapp) env.BRIDGE_ALLOW_SMS='1'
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
  events.push({ url, ...options, event })
  if (held && event.eventId) {
    held.started.resolve()
    await held.release.promise
  }
  return Response.json({ challenge: event.challenge }, { status: mode })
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
  return runInNewContext(source + '\n;({createRelay,config,seal,open,dispatchConversation,apiPercentiles,admitJob,dispatchReceipt,remindUnread})', {
    Request, Response, Headers, URL, TextEncoder, TextDecoder, AbortController,
    crypto, btoa, atob, setTimeout, clearTimeout, fetch: fakeFetch,
  })
}
let api = runtime(), relay = api.createRelay({ now, sleep })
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
const receiver = () => ({
  mode: 'webhook', url: 'https://connectors.api.openai.com/webhook/mcp-events/' + randomUUID(),
  secret: 'whsec_' + randomBytes(32).toString('base64'),
})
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


async function request(name,args={},error) {
  const {result}=await rpc('tools/call',{name,arguments:args})
  const out=result.structuredContent
  assert.deepEqual(Object.keys(out).sort(),['source','transport','data','error','next_action','subscription'].sort())
  assert.equal(result.isError,!!error,JSON.stringify(out))
  assert.equal(out.error,error??null)
  if (error) assert.ok(out.next_action)
  else assert.deepEqual(result.content,[])
  return out
}
// Overlap two independent requests. Keep the first ticket claimed until
// the second starts waiting. Both must complete with exactly one device job.
{
  const blocked=Promise.withResolvers(), release=Promise.withResolvers()
  const tickets=[]
  const mailbox=()=>sql.prepare('SELECT ticket,state FROM '+prefix+'_mailbox').get()
  duringWait=async()=>{
    const job=await poll()
    tickets.push(job.ticket)
    blocked.resolve()
    await release.promise
    assert.equal(job.op,whatsapp?'connection_status':'status')
    const data={read_access:true,writes_enabled:true,send_policy:'chat_review',
      ...(whatsapp?{connected:true,attachments_enabled:true}:{contacts_access:true,reactions_enabled:false})}
    assert.equal(await finish(job,{data}),204)
  }
  const check=request('connection_status')
  await Promise.race([blocked.promise,check.then(()=>assert.fail('Expected an active job'))])
  const began=t
  duringWait=async()=>{
    assert.equal(mailbox().ticket,tickets[0])
    assert.equal(mailbox().state,'claimed')
    release.resolve()
    assert.equal((await check).data.connected,true)
    duringWait=async()=>{
      const job=await poll()
      tickets.push(job.ticket)
      assert.equal(job.op,whatsapp?'recent_messages':'recent')
      assert.equal(job.args.contact,'Example')
      const data={resolution:'not_found',candidates:[],truncated:false,...(!whatsapp&&{messages:[]})}
      assert.equal(await finish(job,{data}),204)
    }
  }
  const lookup=await request('get_messages',{contact:'Example'})
  assert.equal(lookup.data.resolution,'not_found')
  assert.ok(t>began && t-began<4000)
  assert.equal(tickets.length,2)
  assert.equal(new Set(tickets).size,2)
  assert.equal(mailbox(),undefined)

  // A held slot bounds contention. Only unadmitted single-job reads wait.
  const ticket=randomUUID()
  sql.prepare('INSERT INTO '+prefix+"_mailbox VALUES(1,?,?,'claimed','')").run(ticket,t+9000)
  const start=t
  const busy=await request('list_conversations',{query:'Example'},'busy')
  assert.ok(t>start && t-start<=4000)
  assert.match(busy.next_action,/retrying a read/)
  const after=t
  await request('prepare_message',{transport:whatsapp?'whatsapp':'imessage',
    chat_id:String(live.chat_id),text:'Unsent fixture'},'busy')
  assert.equal(t,after)
  assert.equal(mailbox().ticket,ticket)
  sql.prepare('DELETE FROM '+prefix+'_mailbox WHERE ticket=?').run(ticket)
}

// A cancelled or late waiter cannot claim a newly opened slot. Ambiguous
// database failures must propagate without another insert.
{
  const op=whatsapp?'connection_status':'status'
  for (const outcome of ['abort','late','error','accepted']) {
    let attempts=0
    const controller=new AbortController()
    const insert={bind:()=>({run:()=>{
      attempts++
      if (outcome==='error') throw Error('database unavailable')
      return {meta:{changes:outcome==='accepted'?1:0}}
    }})}
    const pause=async()=>{ if (outcome==='abort') controller.abort(); else t+=4500 }
    const job=api.admitJob(insert,op,randomUUID(),t+10000,'fixture',now,pause,controller.signal)
    if (outcome==='error') await assert.rejects(job,/database unavailable/)
    else await job
    assert.equal(attempts,1,outcome)
  }
}
console.log('PASS overlapping device reads, bounded contention, cancellation and single admission')


const samples=Array.from({length:20},(_,i)=>({detected_at:t,send_submitted_at:t+(i+1)*10}))
assert.deepEqual({...api.apiPercentiles(samples).detection_to_submission},{n:20,p50_ms:100,p95_ms:190})
const catalog=(await rpc('tools/list')).result.tools
const names=['list_conversations','get_messages','prepare_message','send_message','get_send_status','subscribe',
  'unsubscribe','get_pending','acknowledge','read_attachment','connection_status']
assert.deepEqual(catalog.map(t=>t.name),names)
const publicSchema=JSON.stringify(catalog)
assert.doesNotMatch(publicSchema,/conversation\.reply|recent_messages|watch_id|No local paths/i)
if (whatsapp) assert.doesNotMatch(publicSchema,/\bsms\b|\bmms\b|imessage|short_code|sms_address|"recipient"/i)
const prepare=catalog.find(t=>t.name==='prepare_message')
for (const field of ['recipient','short_code']) assert.equal(field in prepare.inputSchema.properties,!whatsapp)
assert.deepEqual(prepare._meta['openai/fileParams'],['file'])
assert.match(prepare.inputSchema.properties.file.description,/client uploads/i)
assert.match(catalog[3].description,/per-draft review/)
for (const tool of catalog) {
  const {data,error,next_action}=tool.outputSchema.properties
  assert.ok(Object.keys(data.properties).length,tool.name)
  assert.ok(error.description && next_action.description)
}
const schemaOf=name=>catalog.find(t=>t.name===name).outputSchema.properties
const pageFields=schemaOf('get_pending').data.properties
for (const key of ['subscription_id','cursor','messages','replayed','already_handled','already_claimed','more_pending','latency'])
  assert.ok(pageFields[key],key)
assert.ok(schemaOf('get_pending').subscription.properties.notification_expires_at)
assert.ok(schemaOf('get_messages').data.properties.next_before_message_id)
assert.ok(schemaOf('get_send_status').data.properties.correlation_id)
assert.deepEqual(Object.keys(catalog[3].inputSchema.properties),['draft_id'])
await request('send_message',{draft_id:randomUUID(),text:'changed'},'invalid_arguments')
await request('send_sms',{},'operation_disabled')
await request('prepare_message',{text:'missing transport'},'invalid_arguments')
const transport=whatsapp?'whatsapp':'sms'
const target={chat_id:String(live.chat_id),transport}
const name='reply.received'
const eventsList=(await rpc('events/list')).result.events
assert.deepEqual(eventsList.map(e=>e.name),[name,'send.status_changed'])
assert.doesNotMatch(JSON.stringify(eventsList),/watch_id/)
assert.deepEqual(eventsList[0].payloadSchema.required,['subscription_id','cursor','message_id'])
for (const field of ['chat_id','subscription_id','transport']) assert.ok(eventsList[0].inputSchema.properties[field])
const register=(delivery,filter,options={})=>rpc('events/subscribe',{name,arguments:filter,delivery,...options})
const remove=(delivery,filter)=>rpc('events/unsubscribe',{name,arguments:filter,delivery:{mode:'webhook',url:delivery.url}})
const direct={...target,live_support:true}
const endpoint=receiver()
mode=503
const bad=await register(endpoint,direct)
assert.equal(bad.error.code,-32015)
assert.equal(bad.error.data.reason,'callback_5xx')
assert.ok(bad.error.data.retryable && bad.error.data.next_action)
await request('get_pending',target,'subscription_not_found')
mode=200
pin=live
const registration=(await register(endpoint,direct)).result
assert.ok(registration.id)
assert.equal(pin,null)
verify(events.at(-1),endpoint,registration.id)
const n=events.length
const missing={subscription_id:randomUUID()}
assert.equal((await register(endpoint,missing)).error.data.reason,'subscription_not_found')
assert.deepEqual((await remove(endpoint,missing)).result,{})
await register(endpoint,{...direct,live_support:false})
sql.prepare('UPDATE conversation_streams SET due=? WHERE stopped IS NULL').run(t+8000)
assert.equal((await request('get_pending',{...target,status_only:true})).subscription.live_support,false)
await register(endpoint,direct)
assert.equal(sql.prepare('SELECT due FROM conversation_streams').get().due,t)
const current=await request('subscribe',target)
const gen=current.data.subscription_id
const filter=current.data.event.arguments
assert.deepEqual(current.data.event,{name,arguments:{subscription_id:gen}})
assert.equal(current.subscription.notifications,'active')
assert.equal(current.subscription.live_support,true)
for (const extra of [{watch_id:gen},target]) {
  assert.equal((await register(endpoint,{...filter,...extra})).error.data.reason,'invalid_parameters')
}
assert.equal((await register(endpoint,{watch_id:gen})).result.id,registration.id)
assert.equal((await register(endpoint,filter)).result.id,registration.id)
assert.equal((await register(endpoint,direct)).result.id,registration.id)
assert.equal(events.length,n)
const byID={subscription_id:gen}
const pending=async opts=>(await request('get_pending',{...byID,...opts})).data
const status=async()=>pending({status_only:true})
const ack=async cursor=>(await request('acknowledge',{...byID,cursor})).data
const start=t
assert.deepEqual((await pending({wait_seconds:15})).messages,[])
assert.equal(t-start,15000)
// An overdue live check gets the next device poll before another
// routine read. Once collected the read can claim the free mailbox.
let a
duringWait=async()=>{
  a=await collect(100)
  duringWait=async()=>{
    const job=await poll()
    assert.equal(job.op,whatsapp?'connection_status':'status')
    const data={read_access:true,writes_enabled:true,send_policy:'chat_review',
      ...(whatsapp?{connected:true,attachments_enabled:true}:{contacts_access:true,reactions_enabled:false})}
    assert.equal(await finish(job,{data}),204)
  }
}
assert.equal((await request('connection_status')).data.connected,true)
assert.ok(a)
const page1=page(100,[message(101,5000)],true)
held={started:Promise.withResolvers(),release:Promise.withResolvers()}
assert.equal(await finish(a,page1),204)
await held.started.promise
const sent=events.at(-1)
verify(sent,endpoint,registration.id)
assert.equal(sent.event.name,name)
assert.deepEqual(sent.event.data,{subscription_id:gen,cursor:sent.event.cursor,message_id:whatsapp?'message.101':'101'})
assert.ok(!sent.body.includes('private reply'))
assert.equal(await finish(a,page1),409)
assert.equal(await finish(await collect(101),page(101,[message(102,1000),message(103,60000)])),204)
assert.equal(batches(gen).length,2)
assert.equal(events.length,n+1)
held.release.resolve()
held=null
await drain()
// Simulate an idle agent. Notification B should already have been posted
// and accepted, but B must never be consumed or acknowledged ahead of A.
assert.equal(events.length,n+2)
const notifiedNext=events.at(-1)
assert.deepEqual(notifiedNext.event.data,{
  subscription_id:gen,cursor:batches(gen)[1].cursor,message_id:whatsapp?'message.102':'102',
})
assert.equal(batches(gen)[1].first_post,t)
assert.equal(batches(gen)[1].accepted,t)
assert.ok(!notifiedNext.body.includes('private reply'))
// A second selector on get_pending cross-checks the same generation before
// any page claim. A stale ID never falls through to a valid chat selector.
{
  const both={...byID,...target}
  for (const selector of [target,byID,both,{...byID,chat_id:live.chat_id}]) {
    const check=await request('get_pending',{...selector,status_only:true})
    assert.equal(check.transport,transport)
    assert.equal(check.data.subscription_id,gen)
    assert.equal(check.data.chat_id,target.chat_id)
    assert.equal(check.data.pending,true)
  }
  await request('get_pending',{},'subscription_required')
  await request('get_pending',{...target,...missing},'subscription_not_found')
  await request('get_pending',{...both,subscription_id:'bad'},'invalid_arguments')
  await request('get_pending',{...both,chat_id:whatsapp?'bad.id':'07'},'invalid_arguments')
  const conflicts=[{...both,chat_id:whatsapp?'WA_fixture':8}]
  if (!whatsapp) {
    // This chat has only an SMS subscription. Missing transport defaults
    // to iMessage for chat-only lookups, but is inferred from a subscription.
    await request('get_pending',{chat_id:live.chat_id},'subscription_not_found')
    await request('get_pending',{...byID,transport:'imessage'},'subscription_not_found')
    conflicts.push({...both,transport:'imessage'})
  }
  for (const selector of conflicts) {
    const result=await request('get_pending',{...selector,event_cursor:sent.event.cursor},'subscription_mismatch')
    assert.deepEqual(result.data,{})
    assert.equal(result.subscription.subscription_id,undefined)
    assert.match(result.next_action,/matching identifiers/)
  }
  await request('unsubscribe',both,'subscription_required')
  await request('acknowledge',{...both,cursor:sent.event.cursor},'subscription_required')
  assert.ok(batches(gen).every(b=>b.fetched==null && b.acknowledged==null))
}
t+=63000
const later=await pending({event_cursor:notifiedNext.event.data.cursor})
assert.equal(later.earlier_cursor,sent.event.data.cursor)
assert.deepEqual(later.messages,[])
assert.ok(batches(gen).every(b=>b.fetched==null))
await request('acknowledge',{...byID,cursor:notifiedNext.event.data.cursor},'invalid_cursor')
const started=t+=123000
t+=200
const attempts=await Promise.all([target,{chat_id:live.chat_id}].map(selector=>
  pending({...selector,event_cursor:sent.event.cursor,task_started_at:started})))
assert.equal(attempts.filter(item=>item.already_claimed).length,1)
const head=attempts.find(item=>!item.already_claimed)
assert.equal(head.messages.length,1)
assert.equal(head.more_pending,true)
assert.equal(head.replayed,false)
assert.equal(head.timing.acceptance_to_task_ms,186000)
assert.equal((await pending({wait_seconds:15})).already_claimed,true)
assert.equal((await pending({event_cursor:notifiedNext.event.data.cursor})).earlier_cursor,head.cursor)
assert.equal(head.timing.first_read_at,t)
assert.equal((await pending()).replayed,true)
assert.equal((await status()).latency.stages.acceptance_to_task.p95_ms,186000)
assert.equal((await status()).latency.stages.task_to_first_read.p50_ms,200)
assert.equal((await status()).latency.stages.phone_ingress_to_detection.n,0)
assert.equal((await status()).latency.stages.source_to_detection.p50_ms,1000)
// Exercise MCP preparation, ID-only submission, device confirmation and
// receipt lookup. Link timing only when replying to an already fetched page.
async function sendFixture(id,reply_cursor,options={}) {
  const wa = transport === 'whatsapp'
  const draft_id = randomUUID(), text = 'Synthetic support answer', recipient = '+12025550123'
  const target = wa ? {chat_id:live.chat_id} : {recipient}
  const payload = {draft_id,...target,text}
  const selector=options.contact && wa ? {contact:'Alex'} : options.chat ? {chat_id:live.chat_id} : target
  const args = {transport,...selector,text,reply_cursor}
  duringWait = async () => {
    const job = await poll()
    assert.equal(job.op,wa ? 'prepare_whatsapp' : 'sms_draft')
    assert.deepEqual({...job.args},{...selector,text})
    const data = {...payload,...(wa
      ? {confirmation_name:'Alex',expires_in_seconds:180}
      : {expires_at:t+180000})}
    assert.equal(await finish(job,{data}),204)
  }
  const draft = await request('prepare_message',args)
  assert.equal(draft.data.draft_id,draft_id)
  assert.equal(draft.data.status,'draft')
  await request('send_message',{draft_id,text:'Changed'},'invalid_arguments')
  if (options.beforeSend) await options.beforeSend(draft_id)
  if (options.stop) {
    await request('send_message',{draft_id},'busy')
    assert.equal((await request('get_send_status',{correlation_id:draft_id})).data.status,'draft')
    assert.equal(sql.prepare('SELECT count(*) AS n FROM '+prefix+'_mailbox').get().n,0)
    return draft_id
  }
  const queued = await request('send_message',{draft_id})
  assert.equal(queued.data.status,'queued')
  assert.equal(queued.data.correlation_id,draft_id)
  assert.equal((await request('send_message',{draft_id})).data.status,'queued')
  const sendJob = await poll()
  assert.equal(sendJob.op,wa ? 'send_whatsapp' : 'submit_sms')
  assert.deepEqual({...sendJob.args},payload)
  const message_id = wa ? 'outgoing.'+id : id
  const data = wa ? {draft_id,...target,status:'submitted',message_id} : {status:'sent',message_id}
  if (options.delay) await options.delay(draft_id,sendJob)
  assert.equal(await finish(sendJob,{data}),204)
  const receipt = await request('get_send_status',{correlation_id:draft_id})
  assert.equal(receipt.data.status,'sent')
  assert.equal(receipt.data.message_id,String(message_id))
  if (wa) assert.equal(receipt.data.evidence,'whatsapp_client_sent')
  if (reply_cursor) {
    assert.equal(receipt.data.timing.send_status,'sent')
    assert.equal(receipt.data.timing.send_submitted_at,queued.data.queued_at)
    assert.ok(receipt.data.timing.send_confirmed_at>=receipt.data.timing.send_submitted_at)
  }
  assert.equal((await request('send_message',{draft_id})).data.status,'sent')
  return draft_id
}
await sendFixture(701,head.cursor)

const stages=(await status()).latency.stages
assert.equal(stages.submission_to_confirmation.n,1)
assert.ok(stages.detection_to_submission.p95_ms>=137000)

const pair=await Promise.all([ack(head.cursor),ack(head.cursor)])
assert.deepEqual(pair.map(x=>x.repeated).sort(),[false,true])
assert.ok(pair.every(x=>x.more_pending))
await drain()
assert.equal(events.length,n+2)
assert.equal((await pending({event_cursor:head.cursor})).already_handled,true)
assert.equal((await status()).timing.first_read_at,null)
assert.ok(pair.every(r=>r.next_event_cursor===notifiedNext.event.data.cursor))
const claims=await Promise.all([
  pending({event_cursor:pair[0].next_event_cursor}),
  pending({wait_seconds:30}),
  pending({event_cursor:notifiedNext.event.data.cursor}),
])
assert.equal(claims.filter(x=>x.already_claimed).length,2)
const tail=claims.find(x=>!x.already_claimed)
assert.equal(tail.timing.detection_to_webhook_ms,0)
assert.equal(tail.cursor,notifiedNext.event.data.cursor)
assert.deepEqual(tail.messages.map(x=>x.message_id),whatsapp?['message.102','message.103']:['102','103'])
assert.equal((await ack(tail.cursor)).more_pending,false)
assert.equal((await status()).pending,false)
if (whatsapp) {
  // A linked-device resync may reinsert a previous message with a new
  // row number but the same stable WhatsApp ID.
  assert.equal(await finish(await collect(103),page(103,[message(103,100)])),204)
  assert.equal((await status()).pending,false)
}
const position=whatsapp?104:103
const lost=await collect(position)
mode=503
const before=t
// Suspend the 30 s fallback at its first sleep. A second request must be
// able to prepare, submit and confirm a send before the wait resumes, even
// with a stream collection already in flight and the callback unavailable.
const sleeping=Promise.withResolvers(), resume=Promise.withResolvers()
duringWait=()=>{ sleeping.resolve(); return resume.promise }
const waitingForReply=pending({wait_seconds:30})
await Promise.race([sleeping.promise,waitingForReply.then(()=>assert.fail('Expected a live wait'))])
assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM '+prefix+'_mailbox').get().n,0)
await sendFixture(702)
assert.ok(t-before<3000)
assert.equal(await finish(lost,page(position,[message(105,200)])),204)
resume.resolve()
const fallback=await waitingForReply
assert.deepEqual(fallback.messages.map(x=>x.message_id),[whatsapp?'message.105':'105'])
assert.equal(fallback.replayed,false)
assert.ok(t-before<3000)
await drain()
mode=200
t+=2000
await api.dispatchConversation(env,now,gen)
assert.equal(events.at(-1).event.eventId,events.at(-2).event.eventId)
assert.equal((await ack(fallback.cursor)).more_pending,false)
assert.equal((await status()).latency.stages.detection_to_event.n,3)
// Keep every batch unacknowledged through a long host scheduling delay.
// Duplicate wakeups and the live fallback race for each page on resumption.
{
  const initial=events.length, count=48, ids=[]
  let row=105
  for (let i=0;i<count;i++) {
    t+=1650
    const items=Array.from({length:4},(_,j)=>message(row+j+1,j*10))
    assert.equal(await finish(await collect(row),page(row,items)),204)
    row+=items.length
    await drain()
    const unique=new Set(events.slice(initial).map(e=>e.event.data.cursor))
    assert.equal(unique.size,i+1)
  }
  const wakes=events.slice(initial).map(e=>e.event.data)
  assert.equal(wakes.length,count+1)
  assert.equal(wakes.filter(d=>d.cursor===wakes[0].cursor).length,2)
  const burst=Array.from(new Map(wakes.map(d=>[d.cursor,d])).values())
  assert.equal(new Set(burst.map(d=>d.cursor)).size,count)
  t+=186000
  assert.equal((await pending({event_cursor:burst.at(-1).cursor})).earlier_cursor,burst[0].cursor)
  for (let i=0;i<count;i++) {
    const event_cursor=burst[i].cursor
    const results=await Promise.all([
      pending({event_cursor}),pending({event_cursor}),pending({wait_seconds:20}),pending({event_cursor}),
    ])
    assert.equal(results.filter(r=>r.already_claimed).length,3)
    const win=results.find(r=>!r.already_claimed)
    assert.equal(win.messages[0].message_id,burst[i].message_id)
    ids.push(...win.messages.map(m=>m.message_id))
    assert.equal((await ack(win.cursor)).next_event_cursor,burst[i+1]?.cursor)
    assert.equal((await pending({event_cursor})).already_handled,true)
  }
  assert.deepEqual(ids,Array.from({length:count*4},(_,i)=>(whatsapp?'message.':'')+(106+i)))
  assert.equal((await status()).pending,false)
}
await remove(endpoint,filter)
assert.equal((await request('get_pending',{...byID,status_only:true})).subscription.status,'completed')
await request('unsubscribe',byID)
assert.equal(stream(gen),undefined)
assert.equal(sql.prepare('SELECT count(*) AS n FROM observed_replies').get().n,0)
// The older host may only expose watch_id in registration and update.
pin=live
const once=await request('subscribe',{...direct,mode:'once',timeout_seconds:30})
assert.equal(once.subscription.notifications,'unregistered')
const stable={watch_id:once.data.subscription_id}
assert.ok((await register(endpoint,stable)).result.id)
const second=receiver()
assert.ok((await register(second,stable)).result.id)
await remove(endpoint,stable)
const oncePage=await collect(100)
assert.equal(await finish(oncePage,page(100,[message(101,500)])),204)
await drain()
assert.deepEqual(events.at(-1).event.data,stable)
const last=await request('get_pending',target)
assert.equal(last.subscription.status,'completed')
assert.equal(last.subscription.notifications,'active')
assert.equal(last.data.messages.length,1)
await request('acknowledge',{...target,cursor:last.data.cursor})
const idle=await devicePost('poll',{time:++t,challenge:randomUUID()})
assert.equal(idle.status,204)
await request('unsubscribe',target)
await request('unsubscribe',target)
await drain()
// A late, authenticated submission result must resolve only its claimed
// receipt, without changing the expiry policy for ordinary device results.
{
  const route={chat_id:live.chat_id}, text='Delayed fixture', draft_id=randomUUID()
  const address='+12025550123'
  const kind=whatsapp?'whatsapp':'imessage'
  duringWait=async()=>{
    const job=await poll()
    const data={draft_id,text,...(whatsapp?{...route,confirmation_name:'Alex',expires_in_seconds:180}
      :{recipients:[address],expires_at:t+180000})}
    assert.equal(await finish(job,{data}),204)
  }
  await request('prepare_message',{...route,transport:kind,text})
  await request('send_message',{draft_id})
  const claimed=await poll()
  t=claimed.deadline+750
  const status=async()=>(await request('get_send_status',{correlation_id:draft_id})).data.status
  const proofPending=(await request('get_send_status',{correlation_id:draft_id})).data
  assert.equal(proofPending.status,'queued')
  assert.equal(proofPending.pending_until,proofPending.queued_at+60000)
  assert.equal(proofPending.confirmed_at,null)
  t=proofPending.pending_until-1
  assert.equal(await status(),'queued')
  t+=1
  assert.equal(await status(),'uncertain')
  const data=whatsapp?{draft_id,...route,status:'submitted',message_id:'late.1'}:{status:'submitted'}
  if (whatsapp) assert.equal(await finish(claimed,{data:{...data,chat_id:'wrong'}}),409)
  assert.equal(await finish(claimed,{data}),204)
  assert.equal(await finish(claimed,{data}),409)
  assert.equal(await status(),whatsapp?'sent':'submitted')
}
// Synthetic host contract only. The fixture provides a separate executor
// and simulated clock. It does not measure or guarantee host scheduling.
{
  const delivery=receiver()
  pin=live
  const registration=(await register(delivery,direct)).result
  await drain()
  const saveStart=t, saveGate=Promise.withResolvers(), wake=Promise.withResolvers()
  let saved=false
  const foreground=saveGate.promise.then(()=>{ saved=true; return t-saveStart })
  const handler=wake.promise.then(async ({subscription_id,cursor,message_id})=>{
    const task_started_at=t
    t+=120 // synthetic request transit after the worker starts
    const claim=async args=>(await request('get_pending',{subscription_id,task_started_at,...args})).data
    const claims=await Promise.all([
      claim({event_cursor:cursor}),claim({event_cursor:cursor}),claim({wait_seconds:20}),
    ])
    assert.equal(claims.filter(x=>x.already_claimed).length,2)
    const owner=claims.find(x=>!x.already_claimed)
    assert.equal(owner.cursor,cursor)
    assert.deepEqual(owner.messages.map(m=>m.message_id),[message_id])
    const timing=owner.timing
    assert.equal(timing.task_started_at,task_started_at)
    assert.ok(timing.webhook_accepted_at<task_started_at)
    assert.ok(task_started_at<timing.first_read_at)
    assert.ok(timing.first_read_at-timing.webhook_accepted_at<5000)
    assert.equal(saved,false)
    await sendFixture(703,owner.cursor)
    const ack=await request('acknowledge',{subscription_id,cursor:owner.cursor})
    assert.equal(ack.data.repeated,false)
    assert.equal(ack.data.more_pending,false)
    assert.equal((await claim({event_cursor:cursor})).already_handled,true)
  })

  t+=1000
  assert.equal(await finish(await collect(100),page(100,[message(101,200)])),204)
  await drain()
  const event=events.at(-1)
  verify(event,delivery,registration.id)
  assert.equal(event.event.name,'reply.received')
  const {subscription_id}=event.event.data
  assert.notEqual(subscription_id,gen)
  assert.equal(batches(subscription_id)[0].accepted,t)
  t+=750 // simulated independent dispatch after callback acceptance
  wake.resolve(event.event.data)
  await handler
  assert.equal(saved,false)
  assert.ok(t-saveStart<90000)
  t=saveStart+90000
  saveGate.resolve()
  assert.equal(await foreground,90000)
  assert.equal(saved,true)
  await request('unsubscribe',{subscription_id})
  await drain()
}
// Full MCP route with a synthetic owner, sealed mailbox and mocked webhooks.
// A fixed end time survives duplicate subscription calls and callback renewal.
{
  const delivery=receiver(), receipts=receiver()
  pin=live
  const end=t+2*60*60*1000
  const watch=await request('subscribe',{...target,live_until:end})
  const id=watch.data.subscription_id, selector={subscription_id:id}
  const health=async()=>request('get_pending',{...selector,status_only:true})
  assert.equal(watch.subscription.live_until,end)
  assert.equal((await request('subscribe',{...target,live_until:end})).data.subscription_id,id)
  for (const extra of [{live_until:t-1},{live_until:end,live_support:false},
      {live_until:end,mode:'once'},{live_until:t+5*60*60*1000}])
    await request('subscribe',{...target,...extra},'invalid_arguments')
  const handler=(await register(delivery,selector)).result
  const notice=(delivery,options={},method='events/subscribe')=>rpc(method,{
    name:'send.status_changed',arguments:selector,delivery,...options,
  })
  assert.equal((await notice(receipts,{arguments:{subscription_id:randomUUID()}})).error.data.reason,'subscription_not_found')
  assert.equal((await notice(receipts,{ttlMs:0})).error.data.reason,'invalid_lifetime')
  const registered=(await notice(receipts)).result
  assert.notEqual(handler.id,registered.id)
  verify(events.at(-1),receipts,registered.id)
  const count=events.length
  assert.equal((await notice(receipts)).result.id,registered.id)
  assert.equal(events.length,count)
  mode=503
  assert.equal((await notice(receiver())).error.data.retryable,true)
  mode=200
  t+=31*60*1000
  await register(delivery,selector)
  assert.equal((await health()).subscription.live_until,end)
  assert.equal(await finish(await collect(100),page(100,[message(101,100)])),204)
  await drain()
  const first=events.at(-1).event
  const cursor=first.data.cursor
  const accepted=t
  t+=10001
  const late=await health()
  assert.equal(late.data.latency.overdue_unread,1)
  assert.equal(late.data.latency.oldest_unread_ms,10001)
  assert.equal(late.data.latency.last_incoming_at,accepted)
  // A real device poll starts recovery independently of any host fetch.
  assert.equal(await finish(await collect(101),page(101,[])),204)
  await drain()
  const reminder=events.at(-1)
  verify(reminder,delivery,handler.id)
  assert.notEqual(reminder.event.eventId,first.eventId)
  assert.deepEqual(reminder.event.data,first.data)
  const alerted=events.length
  await api.remindUnread(env,now,cursor)
  assert.equal(events.length,alerted)
  assert.equal((await health()).data.latency.unread_reminders,1)
  const claim=()=>request('get_pending',{...selector,event_cursor:cursor})
  const owners=await Promise.all([claim(),claim()])
  assert.equal(owners.filter(r=>r.data.already_claimed).length,1)
  assert.equal((await health()).data.latency.overdue_unread,0)
  const pending=()=>sql.prepare('SELECT * FROM receipt_notifications WHERE generation=?').get(id)
  const beforeSend=async()=>{
    // Busy at admission. The unrelated operation finishes during the
    // brief priority window without being interrupted or replaced.
    const ticket=randomUUID()
    sql.prepare('INSERT INTO '+prefix+"_mailbox VALUES(1,?,?,'claimed','')").run(ticket,t+9000)
    duringWait=async()=>{
      assert.equal(sql.prepare('SELECT ticket FROM '+prefix+'_mailbox').get().ticket,ticket)
      assert.ok(sql.prepare('SELECT priority_until FROM message_drafts WHERE ticket IS NULL').get().priority_until>t)
      sql.prepare('DELETE FROM '+prefix+'_mailbox WHERE ticket=?').run(ticket)
    }
  }
  const delay=async (draft_id,job)=>{
    await drain()
    const draft=pending().draft
    const before=events.length
    // Uncertain after grace. Retry the same signed event, never the send.
    t+=60001
    mode=503
    await Promise.all([api.dispatchReceipt(env,now,draft),api.dispatchReceipt(env,now,draft)])
    assert.equal(events.length,before+1)
    const uncertain=events.at(-1)
    verify(uncertain,receipts,registered.id)
    assert.equal(uncertain.event.name,'send.status_changed')
    assert.deepEqual(uncertain.event.data,{correlation_id:draft_id,status:'uncertain',revision:1,at:t})
    t+=1001
    mode=200
    await runtime().dispatchReceipt(env,now,draft)
    assert.deepEqual(events.at(-1).event,uncertain.event)
    assert.equal((await request('get_send_status',{correlation_id:draft_id})).data.status,'uncertain')
    assert.equal(sql.prepare('SELECT count(*) AS n FROM message_drafts WHERE ticket=?').get(job.ticket).n,1)
  }
  const outgoing=await sendFixture(704,cursor,{chat:true,beforeSend,delay})
  const result=await request('acknowledge',{...selector,cursor})
  const trace=result.data.timing
  assert.equal(trace.webhook_accepted_at,accepted)
  assert.equal(trace.send_queued_at,trace.send_submitted_at)
  assert.ok(trace.device_claimed_at>=trace.send_queued_at)
  assert.ok(trace.send_confirmed_at>trace.device_claimed_at)
  assert.equal(trace.client_submitted_at,whatsapp?trace.send_confirmed_at:null)
  const stages=(await health()).data.latency.stages
  assert.equal(stages.queue_to_device_claim.n,1)
  assert.equal(stages.device_claim_to_confirmation.n,1)
  assert.equal(stages.confirmation_to_ack.n,1)
  assert.equal(stages.first_read_to_ack.n,1)
  assert.equal(stages.acceptance_to_task.n,0)
  t+=5001
  // Rotate a listener while the old successful request is in flight.
  // Its completion must not erase the new listener's pending update.
  const draft=pending().draft
  held={started:Promise.withResolvers(),release:Promise.withResolvers()}
  const finishing=api.dispatchReceipt(env,now,draft)
  await Promise.race([held.started.promise,finishing.then(()=>assert.fail('expected receipt dispatch'))])
  const next=receiver(), nextReg=(await notice(next)).result
  held.release.resolve()
  await finishing
  held=null
  await notice(receipts,{},'events/unsubscribe')
  assert.equal(pending().draft,draft)
  await api.dispatchReceipt(env,now,draft)
  const final=events.at(-1)
  verify(final,next,nextReg.id)
  assert.deepEqual(final.event.data,{correlation_id:outgoing,status:'sent',revision:2,at:t})
  assert.equal(pending(),undefined)
  const sent=events.length
  await api.dispatchReceipt(env,now,draft)
  assert.equal(events.length,sent)
  assert.equal((await health()).subscription.notifications,'active')
  // Ending priority while a blocked live reply waits cancels that retry.
  assert.equal(await finish(await collect(101),page(101,[message(102,100)])),204)
  await drain()
  const another=(await request('get_pending',selector)).data
  await sendFixture(705,another.cursor,{chat:true,stop:true,beforeSend:async()=>{
    const ticket=randomUUID()
    sql.prepare('INSERT INTO '+prefix+"_mailbox VALUES(1,?,?,'claimed','')").run(ticket,t+9000)
    duringWait=async()=>{
      sql.prepare('DELETE FROM '+prefix+'_mailbox WHERE ticket=?').run(ticket)
      await request('subscribe',{...target,live_support:false})
    }
  }})
  assert.equal(pending(),undefined)
  // A cursor and a contact or phone target cannot prove a chat binding.
  await sendFixture(706,another.cursor,{contact:true})
  assert.equal(pending(),undefined)
  await request('acknowledge',{...selector,cursor:another.cursor})
  await request('subscribe',{...target,live_until:end})
  // Silence never changes the external case or grants further priority.
  t=end
  assert.equal((await health()).subscription.live_support,false)
  assert.equal((await health()).subscription.status,'active')
  await request('subscribe',{...target,live_support:true})
  await request('subscribe',{...target,live_support:false})
  await register(delivery,selector)
  await register(delivery,direct)
  assert.equal((await health()).subscription.live_support,false)
  assert.equal((await register(delivery,{...target,live_until:end})).result.id,handler.id)
  assert.equal((await health()).subscription.live_support,false)
  await request('unsubscribe',selector)
  assert.equal(sql.prepare('SELECT count(*) AS n FROM receipt_listeners').get().n,0)
}
console.log('PASS explicit live deadline, bounded wake recovery, receipt events, late proof, priority and stage timing')

sql.close()
console.log('PASS 11-tool contract and registration, delayed tasks, 15–30 s fallback concurrent with sends, latency, deduplication, one-shot and persistent acknowledgements')
