// Both relay variants use the same synthetic user requests. Check that the
// adapter preserves each signed reader's exact selectors, scope and ordering.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

const root = process.argv[2] || import.meta.dirname
const source = readFileSync(join(root,'worker/index.js'),'utf8')
  .replace('export function createRelay','function createRelay')
  .replace('export default createRelay()','')
const api = runInNewContext(source + '\n;({apiRead,apiWA,apiValid,apiReadTools,inboxJob,inboxResult, map:apiWA ? null : inboxOperations,job:apiWA ? null : readerJob})', {
  Request, Response, Headers, URL, TextEncoder, TextDecoder, AbortController, crypto, btoa, atob,
})
const whatsapp = api.apiWA
const chat_id = whatsapp ? 'wa_conversation' : 7
const transport = whatsapp ? 'whatsapp' : 'sms'
const medium = whatsapp ? {} : {service:transport}
const service = {transport}
const tools = api.apiReadTools()
const call = async (tool,args) => {
  const schema = tools.find(t => t.name === tool).inputSchema
  assert.ok(api.apiValid(schema,{...args,transport}),tool)
  return structuredClone(await api.apiRead(tool,args,service))
}
assert.equal(tools.length,3)
assert.equal(api.apiValid(tools[1].inputSchema,{match:'Fi'}),false)
assert.equal(api.apiValid(tools[1].inputSchema,{limit:21}),false)
assert.equal(api.apiValid(tools[2].inputSchema,{message_id:'1'}),false)
const history = args => call('get_messages',args)
const chats = args => call('list_conversations',args)
let next = null
function respond(name,args,data) {
  assert.equal(next,null)
  next = {name,args,data}
}
service.run = async (name,args) => {
  assert.equal(name,next.name)
  assert.deepEqual(structuredClone(args),next.args)
  const {data} = next
  next = null
  const {op,args:params} = whatsapp ? {op:name,args} : api.job(api.map.get(name),args)
  const policy = {allowSend:false,sms:null}
  if (name === 'read_attachment') {
    assert.ok(api.inboxJob(op,whatsapp ? params : {...params,offset:0},policy))
    return {data,content:[{type:'text',text:'test'}]}
  }
  assert.equal(api.inboxJob(op,params,policy),true,name)
  const packet = {owner:'fixture',device:'fixture',ticket:'fixture',deadline:0,data}
  return api.inboxResult(op,params,packet,policy)
}
const timestamp = '2025-04-05T12:00:00Z'
const file = {size:4,mime_type:'text/plain'}
const name = 'Fixture'
const firstID = whatsapp ? 'msg.1.abc' : 11
const secondID = whatsapp ? 'msg.2.xyz' : 12
const older = whatsapp
  ? {chat_id,message_id:firstID,direction:'sent',timestamp,name,text:'older',sender:'Me',
      attachment:{...file,filename:'note.txt'}}
  : {chat_id,id:firstID,...medium,from_me:true,sent_at:timestamp,chat_name:name,text:'older',
      attachments:[{...file,id:88,name:'note.txt'}]}
const newer = whatsapp
  ? {chat_id,message_id:secondID,direction:'received',timestamp,name,text:'newer',sender:name}
  : {chat_id,id:secondID,...medium,from_me:false,sent_at:timestamp,chat_name:name,text:'newer',
      sender_name:name,unread:true}
const newestFirst = {messages:[newer,older],truncated:true}
const base = {limit:5,...medium}
const scoped = {...base,chat_id}
const target = {chat_id:String(chat_id)}
const expected = [{message_id:String(firstID),direction:'sent'},{message_id:String(secondID),direction:'received'}]
function checkPage(result, paginated) {
  assert.equal(result.data.truncated,true)
  const {messages} = result.data
  assert.deepEqual(messages.map(({message_id,direction}) => ({message_id,direction})),expected)
  assert.equal(messages[0].timestamp,timestamp)
  assert.equal(messages[1].sender,name)
  assert.equal(messages[1].chat_id,String(chat_id))
  assert.equal(messages[0].transport,transport)
  assert.equal(result.data.next_before_message_id,paginated ? String(firstID) : null)
}
respond('recent_messages',{...base,contact:'Fi',direction:'both'},
  whatsapp ? {messages:[older,newer],truncated:true} : newestFirst)
const thread = await history({contact:'Fi'})
checkPage(thread,true)
assert.equal(thread.data.chat_id,String(chat_id))

respond('recent_messages',{...base,direction:'both'},newestFirst)
checkPage(await history({direction:'both'}),false)
respond('recent_messages',{...base,direction:'received'},{messages:[newer],truncated:false})
assert.deepEqual((await history({})).data.messages.map(row => row.text),['newer'])

respond('conversation_history',{...scoped,before_id:whatsapp ? 'msg.3.def' : 13},
  whatsapp ? {messages:[older,newer],truncated:true} : newestFirst)
checkPage(await history({...target,before_message_id:whatsapp ? 'msg.3.def' : '13'}),true)
respond(whatsapp ? 'search_whatsapp' : 'search_imessages',{...scoped,query:'er'},newestFirst)
checkPage(await history({...target,query:'er'}),false)
const candidates = ['Fixture One','Fixture Two'].map((name,n) => whatsapp
  ? {name,chat_id:'wa_'+n,saved_contact:true,destination_hint:'…0123'}
  : {name,id:7+n,peer:'…0123'})
respond('recent_messages',{...base,contact:'Fi',direction:'both'},{
  resolution:'ambiguous',truncated:false,candidates,...(!whatsapp && {messages:[]})})
const ambiguous = await history({contact:'Fi'})
assert.equal(ambiguous.data.resolution,'ambiguous')
assert.equal(ambiguous.data.candidates.length,2)
assert.equal(typeof ambiguous.data.candidates[0].chat_id,'string')
assert.equal(ambiguous.data.candidates[0].destination_hint,'…0123')
assert.deepEqual(ambiguous.data.messages,[])

const chat = whatsapp ? {chat_id,name} : {id:chat_id,name,last_message_at:timestamp}
respond('find_conversations',{...base,...(whatsapp ? {query:'Fi'} : {match:'Fi'})},
  whatsapp ? {conversations:[chat]} : {chats:[chat],truncated:false})
const found = await chats({query:'Fi'})
assert.equal(found.data.view,'lookup')
assert.equal(found.data.conversations[0].chat_id,String(chat_id))
assert.equal(found.data.conversations[0].preview,null)

const {chat_id:ignored,chat_name:ignoredName,...preview} = newer
respond('recent_messages',{...base,direction:'both',view:'conversations'},
  whatsapp ? {conversations:[{...chat,preview:newer}]} : {chats:[{...chat,preview}],truncated:false})
assert.equal((await chats({})).data.conversations[0].preview.text,'newer')
respond('unread_messages',base,whatsapp ? {conversations:[{...chat,preview:newer,unread_count:1}]}
  : {messages:[newer,{...newer,id:10}],truncated:false})
const unread = await chats({view:'unread'})
assert.equal(unread.data.conversations.length,1)
assert.equal(unread.data.conversations[0].unread,true)
const {message_id,attachments} = thread.data.messages[0]
const {attachment_id} = attachments[0]
respond('read_attachment', whatsapp ? {chat_id,message_id:firstID}
  : {message_id:firstID,attachment_id:88,service:transport},
  whatsapp ? {filename:'note.txt',mimeType:'text/plain',size:4} : {...file,name:'note.txt'})
const result = await call('read_attachment',{message_id,attachment_id})
assert.equal(result.content[0].text,'test')
assert.deepEqual(result.data,{transport,message_id,attachment_id,file_name:'note.txt',...file,untrusted_attachment:true})
if (whatsapp) assert.equal((await call('read_attachment',{message_id:'wrong',attachment_id})).error,'invalid_arguments')
for (const args of [{contact:'Fi',query:'er'}, {contact:'Fi',...target}, {before_message_id:'1'},
    {...target,before_message_id:'1',query:'er'}]) {
  const result = await history(args)
  assert.equal(result.error,'invalid_arguments')
  assert.ok(result.next_action)
}
assert.equal((await chats({view:'unread',query:'Fi'})).error,'invalid_arguments')
assert.equal(next,null)
console.log('PASS common read tools, scope, ordering, paging, choices, previews and attachment identity')
