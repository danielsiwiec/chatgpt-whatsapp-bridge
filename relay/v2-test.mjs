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
  return runInNewContext(source + '\n;({createRelay,config,seal,open,dispatchConversation,apiPercentiles,admitJob})', {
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
assert.deepEqual(eventsList.map(e=>e.name),[name])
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
t+=63000
const later=await pending({event_cursor:notifiedNext.event.data.cursor})
assert.equal(later.earlier_cursor,sent.event.data.cursor)
assert.deepEqual(later.messages,[])
assert.ok(batches(gen).every(b=>b.fetched==null))
await request('acknowledge',{...byID,cursor:notifiedNext.event.data.cursor},'invalid_cursor')
const started=t+=123000
t+=200
const attempts=await Promise.all([0,1].map(()=>pending({event_cursor:sent.event.cursor,task_started_at:started})))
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
async function sendFixture(id,reply_cursor) {
  const wa = transport === 'whatsapp'
  const draft_id = randomUUID(), text = 'Synthetic support answer', recipient = '+12025550123'
  const target = wa ? {chat_id:live.chat_id} : {recipient}
  const payload = {draft_id,...target,text}
  const args = {transport,...target,text,reply_cursor}
  duringWait = async () => {
    const job = await poll()
    assert.equal(job.op,wa ? 'prepare_whatsapp' : 'sms_draft')
    assert.deepEqual({...job.args},{...target,text})
    const data = {...payload,...(wa
      ? {confirmation_name:'Alex',expires_in_seconds:180}
      : {expires_at:t+180000})}
    assert.equal(await finish(job,{data}),204)
  }
  const draft = await request('prepare_message',args)
  assert.equal(draft.data.draft_id,draft_id)
  assert.equal(draft.data.status,'draft')
  await request('send_message',{draft_id,text:'Changed'},'invalid_arguments')
  const queued = await request('send_message',{draft_id})
  assert.equal(queued.data.status,'queued')
  assert.equal(queued.data.correlation_id,draft_id)
  assert.equal((await request('send_message',{draft_id})).data.status,'queued')
  const sendJob = await poll()
  assert.equal(sendJob.op,wa ? 'send_whatsapp' : 'submit_sms')
  assert.deepEqual({...sendJob.args},payload)
  const message_id = wa ? 'outgoing.'+id : id
  const data = wa ? {draft_id,...target,status:'submitted',message_id} : {status:'sent',message_id}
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
    assert.equal(events.length,initial+i+1)
  }
  const burst=events.slice(initial).map(e=>e.event.data)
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
sql.close()
console.log('PASS 11-tool contract and registration, delayed tasks, 15–30 s fallback concurrent with sends, latency, deduplication, one-shot and persistent acknowledgements')
