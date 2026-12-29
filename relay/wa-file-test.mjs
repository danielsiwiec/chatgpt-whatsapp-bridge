// Synthetic ChatGPT upload and signed-device transfer. No linked account,
// external network, real file or local credentials are used.
import assert from 'node:assert/strict'
import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {readdirSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {runInNewContext} from 'node:vm'

const root=process.argv[2] || import.meta.dirname
const read=path=>readFileSync(join(root,path),'utf8')
const source=read('worker/index.js')
  .replace('export function createRelay','function createRelay')
  .replace('export default createRelay()','')
const sql=new DatabaseSync(':memory:')
for (const file of readdirSync(join(root,'drizzle')).filter(x=>x.endsWith('.sql')).sort())
  sql.exec(read('drizzle/'+file))
const env={
  DB:{ prepare(query) {
    const stmt=sql.prepare(query)
    return { bind:(...args)=>({run:()=>({meta:stmt.run(...args)}),first:()=>stmt.get(...args) ?? null}) }
  }},
  BRIDGE_OWNER:'fixture-owner', BRIDGE_EMAIL:'owner@example.invalid', BRIDGE_ALLOW_SEND:'1',
  BRIDGE_DEVICE:JSON.stringify({device:randomUUID(),key:randomBytes(32).toString('base64')}),
}
const size=2*1024*1024, step=768*1024
const file=Buffer.alloc(size, 255)
file.write('%PDF-')
const sha256=createHash('sha256').update(file).digest('hex')
const remote='https://files.openai.com/fixture'
let uploaded=file
async function fetch(url,opts) {
  assert.equal(url.href,remote)
  assert.equal(opts.redirect,'error')
  assert.equal(opts.credentials,'omit')
  return new Response(uploaded,{status:200})
}
const api=runInNewContext(source+'\n;({stage,content,exchange,createRelay,config,open,seal})',{
  fetch, Headers, URL, Request, Response, TextEncoder, TextDecoder, crypto, btoa, atob, AbortController,
  AbortSignal, setTimeout, clearTimeout,
})
const c=await api.config(env)
let t=1800000000000, index=0, fault=''
const chat_id='wa_test', filename='fixture.pdf', message_id='MSG.01'
const origin={chat_id,message_id}
const selection={chat_id,file:{file_name:filename,file_id:'selected',download_url:remote,mime_type:'application/pdf'}}
const draft_id=randomUUID(), readID=randomUUID()
let uploadID
function respond({op,args}) {
  const offset=index++*step
  const part=file.subarray(offset,offset+step).toString('base64')
  if(op==='prepare_attachment') {
    uploadID ??= args.transfer_id
    assert.deepEqual({...args},{chat_id,filename,transfer_id:uploadID,size,sha256,offset,data:part})
    if (offset+step<size) return {transfer_id:uploadID,offset:offset+step+(fault==='offset'?1:0)}
    return {draft_id,chat_id,filename,confirmation_name:'Ann',sha256,size}
  }
  assert.equal(op,'read_attachment')
  assert.deepEqual({...args},offset?{...origin,transfer_id:readID,offset}:origin)
  return {...origin,filename,size,sha256,mime_type:'application/pdf',offset,transfer_id:readID,data:part,
    ...(fault==='cross-chat' && index===2 && {chat_id:'wa_other'}),
    ...(fault==='digest' && {sha256:'0'.repeat(64)})}
}
const now=()=>t
const worker=api.createRelay({now,sleep:async()=>assert.fail('no job waiting')})
async function post(kind,fields) {
  const packet=await api.seal(c.key,kind,{...c.bind,...fields},kind==='result')
  assert.ok(packet.length<=1600000)
  return worker.fetch(new Request('https://fixture.invalid/bridge/'+kind,{method:'POST',body:packet}),env,{})
}
async function sleep(ms) {
  t+=ms
  const challenge=randomUUID()
  const poll=await post('poll',{time:t,challenge})
  assert.equal(poll.status,200)
  const packet=await poll.text()
  assert.ok(packet.length<=2150000)
  // The signed helper allows a larger assignment envelope than a plain job.
  const wire=Buffer.from(packet,'base64')
  const additionalData=new TextEncoder().encode('whatsapp-bridge/1/assignment')
  const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:wire.subarray(0,12),additionalData},c.key,wire.subarray(12))
  assert.ok(plain.byteLength<=1600000)
  const assignment=JSON.parse(new TextDecoder().decode(plain))
  assert.equal(assignment.challenge,challenge)
  const job=await api.open(c.key,'job',assignment.packet)
  assert.ok(JSON.stringify(job).length<=1150000)
  const {ticket,deadline}=job
  const response=await post('result',{ticket,deadline,data:respond(job)})
  assert.equal(response.status,204)
}
async function upload() {
  index=0
  uploadID=null
  return api.exchange(env,'prepare_attachment',await api.stage(selection),now,sleep,undefined,selection)
}
async function download() {
  index=0
  return api.exchange(env,'read_attachment',origin,now,sleep)
}
assert.equal((await upload()).data.draft_id,draft_id)
assert.equal(index,3)
const result=await download()
assert.equal(index,3)
assert.equal(api.content(origin,result.data).blocks[0].resource.blob,file.toString('base64'))
uploaded=Buffer.alloc(size+1)
assert.equal((await upload()).error,'attachment_too_large')
assert.equal(index,0)
uploaded=file
fault='offset'
await assert.rejects(upload)
assert.equal(index,1)
fault='cross-chat'
await assert.rejects(download)
assert.equal(index,2)
fault='digest'
await assert.rejects(download)
assert.equal(index,3)
assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM bridge_mailbox').get().n,0)
sql.close()
console.log('PASS 2 MiB uploaded file and download, encrypted frame bounds, digest, scope, sequence and oversize rejection')
