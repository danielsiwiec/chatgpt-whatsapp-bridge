// Exercise atomic admission and asynchronous completion against the real
// Worker helpers. Only preparation and the final Mac result are synthetic.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runInNewContext } from 'node:vm'

const root = process.argv[2] || import.meta.dirname
const file = name => readFileSync(join(root, name), 'utf8')
const sql = new DatabaseSync(':memory:')
for (const name of readdirSync(join(root, 'drizzle')).filter(f => f.endsWith('.sql')).sort())
  sql.exec(file('drizzle/' + name))
const source = file('worker/index.js').replace('export function createRelay', 'function createRelay')
  .replace('export default createRelay()', '')
const wa = source.includes('send_whatsapp')
const mailbox = 'bridge_mailbox'
const DB = {
  prepare(query) {
    const stmt = sql.prepare(query)
    const bind = (...values) => ({
      first: async () => stmt.get(...values) ?? null, run: () => ({ meta: stmt.run(...values) }),
      all: async () => ({results:stmt.all(...values)}),
    })
    return {bind,...bind()}
  },
  batch(requests) {
    sql.exec('BEGIN')
    try {
      const results = requests.map(q => q.run())
      sql.exec('COMMIT')
      return results
    } catch (err) {
      sql.exec('ROLLBACK')
      throw err
    }
  },
}
const owner = 'fixture-owner', device = randomUUID()
const credentials = JSON.stringify({device,key:randomBytes(32).toString('base64')})
const env = {
  DB, BRIDGE_ALLOW_SEND:'1', BRIDGE_ALLOW_SMS:'1',
  BRIDGE_OWNER:owner, BRIDGE_DEVICE:credentials, ...(wa && {BRIDGE_EMAIL:'owner@example.invalid'}),
}
const exports = '({apiSend,apiSendTools,apiReceiptLink,pruneV2Sends,open,config,' +
  (wa ? 'finishWA' : 'finishV2Apple,finishSMS,claimSMS') + '})'
function runtime() {
  return runInNewContext(source+'\n;'+exports, {
    Request,Response,Headers,URL,TextEncoder,TextDecoder,AbortController,crypto,btoa,atob,
    setTimeout,clearTimeout,fetch:()=>{throw Error('Fixture attempted network access')},
  })
}
let api = runtime(), t = 1800000000000
const now = () => t
const c = await api.config(env)
const slot = () => sql.prepare('SELECT * FROM '+mailbox).get()
const rows = () => sql.prepare('SELECT * FROM message_drafts').all()
const plain = o => JSON.parse(JSON.stringify(o))
const text = 'A private fixture draft'
const reply_cursor = randomUUID()
const recipient = '+12025550123'
const chat_id = wa ? 'opaque' : 87
const filename = 'note.png', sha256 = '4'.repeat(64)
let draft, transport, attachment, expected
async function run(op, args) {
  assert.equal(op,attachment ? 'prepare_attachment' :
    wa ? 'prepare_whatsapp' : transport === 'sms' ? 'prepare_sms' : 'prepare_imessage')
  const sms = transport==='sms'
  const target = sms ? {recipient} : {chat_id}
  const uploaded = {file_id:'file-abc',download_url:'https://files.openai.com/fixture',file_name:filename}
  assert.deepEqual(plain(args),{...target,...(attachment
    ? {file:uploaded,...(!wa && {service:transport})} : {text})})
  expected = {draft_id:draft,...(wa ? {chat_id} : sms && !attachment ? {recipient} : {recipients:[recipient]}),
    ...(attachment ? wa ? {filename,sha256} : {file_name:filename,size:8,sha256,service:transport} : {text})}
  return {data:{...expected,...(wa ? {expires_in_seconds:180,confirmation_name:'Alex',...(attachment && {size:8})} : {expires_at:t+180000})}}
}
const ctx = () => ({env,run,now,transport})
const send = (draft_id=draft) => api.apiSend('send_message',{draft_id},ctx())
const check = (correlation_id=draft) => api.apiSend('get_send_status',{correlation_id},ctx())
const prepare = async (medium = wa?'whatsapp':'imessage', file=false) => {
  transport=medium
  attachment=file
  draft=randomUUID()
  const target = medium==='sms' ? {recipient} : {chat_id:String(chat_id)}
  const result = await api.apiSend('prepare_message',{...target,transport,reply_cursor,...(attachment
    ? {file:{file_id:'file-abc',download_url:'https://files.openai.com/fixture',file_name:filename}} : {text})},ctx())
  assert.equal(result.error,undefined)
  assert.equal(result.data.status,'draft')
  assert.equal(result.reply_cursor,reply_cursor)
  assert.equal(result.data.draft_id,draft)
  assert.equal(result.data.expires_at,t+180000)
  if (file) assert.equal(result.data.file_name,filename)
  return draft
}
const tools = api.apiSendTools(env)
assert.deepEqual(plain(tools.map(t=>t.name)),['prepare_message','send_message','get_send_status'])
assert.deepEqual(plain(Object.keys(tools[1].inputSchema.properties)),['draft_id'])
assert.deepEqual(plain(tools[0]._meta['openai/fileParams']),['file'])
assert.equal(api.apiSendTools({...env,BRIDGE_ALLOW_SEND:'0'}).length,0)

const first = await prepare()
await prepare()
assert.equal((await send(first)).error,'draft_unavailable')
assert.equal((await api.apiSend('send_message',{draft_id:draft,text:'modified'},ctx())).error,'invalid_arguments')
assert.equal(slot(), undefined)
assert.equal(rows().length,1)
for (const value of [text,recipient,reply_cursor,draft,owner,device]) assert.ok(!JSON.stringify(rows()).includes(value))

// Force an interruption between mailbox insertion and consuming the draft.
sql.exec("CREATE TEMP TRIGGER reject_send BEFORE UPDATE OF ticket ON message_drafts BEGIN SELECT RAISE(ABORT,'fixture interruption'); END")
assert.equal((await send()).error,'send_uncertain')
assert.equal(slot(),undefined)
assert.equal((await check()).data.status,'draft')
sql.exec('DROP TRIGGER reject_send')

for (const [medium,file] of (wa ? [['whatsapp',false],['whatsapp',true]]
  : [['imessage',false],['imessage',true],['sms',false],['sms',true]])) {
  if (medium!==transport || file!==attachment) await prepare(medium,file)
  const attempts = await Promise.all([send(),send()])
  for (const attempt of attempts) {
    assert.equal(attempt.error,undefined)
    assert.equal(attempt.data.status,'queued')
    assert.equal(attempt.data.correlation_id,draft)
    assert.equal(attempt.reply_cursor,reply_cursor)
  }
  const queued = slot(), job = await api.open(c.key,'job',queued.packet)
  assert.deepEqual(plain(job.args),expected)
  assert.equal(queued.state,'queued')
  assert.equal((await check()).data.status,'queued')
  assert.equal((await api.apiReceiptLink(env,draft,now)).reply_cursor,reply_cursor)
  sql.exec("UPDATE "+mailbox+" SET state='claimed',packet=''")
  const data = wa ? {status:'submitted',draft_id:draft,chat_id,message_id:'message.77'} :
    file ? {status:'sent',message_id:77,attachment_id:88} : medium==='sms'
      ? {status:'sent',message_id:77} : {status:'submitted'}
  const result = {owner,device,ticket:job.ticket,deadline:job.deadline,data}
  api=runtime()
  t+=250
  const finish = wa ? api.finishWA : job.op==='submit_sms' ? api.finishSMS : api.finishV2Apple
  assert.equal(await finish(env,c,result,now),true)
  assert.equal(await finish(env,c,result,now),false)
  assert.equal(slot(),undefined)
  const receipt = await check()
  const status = wa ? 'sent' : data.status
  assert.equal(receipt.data.status,status)
  if (wa) {
    assert.equal(receipt.data.evidence,'whatsapp_client_sent')
    assert.equal(receipt.data.confirmed_at,t)
  }
  if (data.message_id) assert.equal(receipt.data.message_id,String(data.message_id))
  assert.equal(receipt.reply_cursor,reply_cursor)
  assert.equal((await send()).data.status,status)
  assert.equal(slot(),undefined)
}

// Only a verification job may follow an unverified SMS. An independently
// restarted Worker still returns the same correlation and a later exact ID.
if (!wa) {
  await prepare('sms',false)
  assert.equal((await send()).data.status,'queued')
  const job = await api.open(c.key,'job',slot().packet)
  sql.exec("UPDATE "+mailbox+" SET state='claimed',packet=''")
  sql.prepare('UPDATE message_drafts SET claimed=? WHERE ticket=?').run(t,job.ticket)
  const delayed = {owner,device,ticket:job.ticket,deadline:job.deadline,data:{status:'unverified'}}
  assert.equal(await api.finishSMS(env,c,delayed,now),true)
  const pending=(await check()).data
  assert.equal(pending.status,'queued')
  assert.equal(pending.pending_until,t+60000)
  assert.equal(pending.confirmed_at,null)
  assert.equal((await send()).data.status,'queued')
  assert.equal(slot(),undefined)
  t+=750
  api=runtime()
  const guard=mailbox.replace('mailbox','poll_guard')
  sql.prepare('INSERT INTO '+guard+'(slot,seen) VALUES(1,?)').run(t)
  const poll = {time:t,challenge:randomUUID()}
  const response = await api.claimSMS(env,c,poll,()=>false,now)
  const assignment = await api.open(c.key,'assignment',await response.text())
  const verify = await api.open(c.key,'job',assignment.packet)
  assert.equal(verify.op,'check_sms_send')
  assert.deepEqual(plain(verify.args),{correlation_id:draft})
  assert.equal((await check()).data.status,'queued')
  const result = {owner,device,ticket:verify.ticket,deadline:verify.deadline,data:{status:'sent',message_id:99}}
  assert.equal(await api.finishSMS(env,c,result,now),true)
  const final = await check()
  assert.equal(final.data.status,'sent')
  assert.equal(final.data.message_id,'99')
  assert.equal(final.data.correlation_id,draft)
  assert.equal(final.data.confirmed_at,t)
  assert.equal(final.data.pending_until,undefined)
}
const expired = await prepare()
t+=180001
assert.equal((await send(expired)).error,'draft_unavailable')
const unknown = await prepare()
assert.equal((await send(unknown)).data.status,'queued')
t+=20000
assert.equal((await check(unknown)).data.status,'uncertain')
assert.equal((await send(unknown)).data.status,'uncertain')
assert.equal(slot().deadline<t,true)
t+=900000
await api.pruneV2Sends(env,now)
assert.equal(rows().length,0)
assert.equal((await check(unknown)).error,'receipt_unavailable')
sql.close()
console.log('PASS encrypted ID-only drafts, atomic handoff, concurrent submissions, restart, expiry and late receipts')
