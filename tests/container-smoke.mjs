// Run against a locally built image. All containers and volumes are unique test fixtures.
import assert from 'node:assert/strict'
import { randomUUID, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
const image = process.argv[2] ?? 'xuande:1.0'
const prefix = 'xuande-test-' + randomUUID(),
  containers = [],
  volumes = []
const password = randomBytes(24).toString('hex')
function docker(args, input, env = {}) {
  const r = spawnSync('docker', args, {
    input,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    windowsHide: true,
  })
  if (r.status !== 0) throw new Error(r.stderr || 'Docker failed')
  return r.stdout.trim()
}
function volume(s) {
  const name = prefix + '-' + s
  docker(['volume', 'create', name])
  volumes.push(name)
  return name
}
function run(s, vol, first) {
  const name = prefix + '-' + s,
    args = ['run', '-d', '--name', name, '-v', vol + ':/data']
  if (first) args.push('-e', 'XUANDE_PASSWORD')
  docker([...args, first ? process.argv[3] ?? image : image], undefined, { XUANDE_PASSWORD: password })
  containers.push(name)
  return name
}
function inside(container, code) {
  return docker(
    ['exec', '-i', '-e', 'QA_PASSWORD', container, 'node', '--input-type=module', '-'],
    code,
    { QA_PASSWORD: password },
  )
}
const ready = `
const url='http://127.0.0.1:3000'
let health
for(let i=0;i<60;i++){try{health=await fetch(url+'/health');if(health.ok)break}catch{};await new Promise(r=>setTimeout(r,250))}
if(!health?.ok)throw new Error('health check failed')
const login=await fetch(url+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:process.env.QA_PASSWORD})})
if(!login.ok)throw new Error('login failed')
const cookie=login.headers.get('set-cookie').split(';')[0]
async function api(path,method='GET',body){const r=await fetch(url+'/api'+path,{method,headers:{cookie,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});if(!r.ok)throw new Error(await r.text());return r.json()}
`
try {
  const original = volume('data'),
    restored = volume('restored'),
    first = run('first', original, true)
  const bid = inside(
    first,
    ready +
      `
if((await fetch(url+'/api/books')).status!==401)throw new Error('private route')
const book=await api('/books','POST',{title:'容器迁移验收'})
await api('/books/'+book.id+'/import','POST',{volume:'第一卷',items:[{title:'第一章',text:'水声停了。'}]})
const g=await api('/settings/gateways','POST',{name:'测试网关',url:'http://127.0.0.1:39000/v1',key:'fixture-key',protocol:'chat'})
await api('/settings/models','POST',{name:'测试模型',model:'demo',gateway:g.id})
console.log(book.id)`,
  )
  docker(['restart', first])
  assert.equal(inside(first, ready + "console.log((await api('/books'))[0].id)"), bid)
  docker(['stop', first])
  docker([
    'run',
    '--rm',
    '--user',
    '0',
    '--entrypoint',
    'cp',
    '-v',
    original + ':/source:ro',
    '-v',
    restored + ':/target',
    image,
    '-a',
    '/source/.',
    '/target/',
  ])
  const next = run('restore', restored, false)
  const reply = inside(
    next,
    ready +
      `
const book=await api('/books/'+(await api('/books'))[0].id)
const chapter=await api('/books/'+book.id+'/chapters/'+book.chapters[0].id)
const config=await api('/settings')
console.log(JSON.stringify([book.id,chapter.text,chapter.history.length,config.bindings.writer===config.models[0].id]))`,
  )
  assert.deepEqual(JSON.parse(reply), [bid, '水声停了。', 1, true])
  const continued = inside(next, ready + String.raw`
const {createServer}=await import('node:http')
const fixture=createServer(async(req,res)=>{
  let raw='';for await(const part of req)raw+=part
  const body=JSON.parse(raw)
  const input=body.messages.find(message=>message.role==='tool')
  const name=input?'write_task_file':'read_task_file'
  const args={}
  if(input){
    const content=input.content
    const prompt=JSON.parse(Array.isArray(content)?content.map(x=>x.text).join(''):content)
    const segments=[{id:'s1',start:prompt.text,time:'当天',pov:'林远'}]
    if(prompt.parts) args.content={facts:[],uses:[]}
    else if(prompt.task?.includes('一次性完成按实际正文分场')) args.content={segments,facts:[],uses:[]}
    else if(prompt.task?.includes('按实际正文分场')) args.content=segments
    else args.content='他打开窗。'
  }
  const tool_calls=[{index:0,id:'call_'+name,type:'function',function:{name,arguments:JSON.stringify(args)}}]
  res.writeHead(200,{'content-type':'text/event-stream'})
  for(const [delta,finish_reason] of [[{role:'assistant',tool_calls},null],[{},'tool_calls']])
    res.write('data: '+JSON.stringify({id:'demo',choices:[{index:0,delta,finish_reason}]})+'\n\n')
  res.end('data: [DONE]\n\n')
})
await new Promise(resolve=>fixture.listen(39000,'127.0.0.1',resolve))
try{
  const bp='/books/'+(await api('/books'))[0].id
  async function wait(id){
    const stream=await fetch(url+'/api'+bp+'/jobs/'+id+'/events',{headers:{cookie},signal:AbortSignal.timeout(15000)})
    await stream.text()
    const job=await api(bp+'/jobs/'+id)
    if(job.status!=='done')throw new Error(job.error)
    return job
  }
  const ch=(await api(bp)).chapters[0]
  await wait((await api(bp+'/chapters/'+ch.id+'/jobs','POST',{kind:'archive'})).id)
  const next=await api(bp+'/chapters','POST',{title:'第二章',volume:'第一卷'}), cp=bp+'/chapters/'+next.id
  await api(cp+'/scenes','PUT',[{pov:'林远',time:'次日',goal:'开窗'}])
  const draft=await wait((await api(cp+'/jobs','POST',{kind:'write'})).id)
  const accepted=await api(cp+'/accept/'+draft.id,'POST',{version:'',base:''})
  await wait((await api(cp+'/finalize','POST',accepted)).run)
  const result=await api(cp)
  console.log(JSON.stringify([result.text,result.archive]))
}finally{fixture.closeAllConnections();fixture.close()}
`)
  assert.deepEqual(JSON.parse(continued), ['他打开窗。', 'ready'])
  console.log('Docker 验收通过：首次安装、重启、停机备份、恢复、迁移后续章生成与定稿归档。')
} finally {
  for (const name of containers.reverse()) docker(['rm', '-f', name])
  for (const name of volumes.reverse()) docker(['volume', 'rm', name])
}
