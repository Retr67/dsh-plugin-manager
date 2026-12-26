import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { setTimeout as wait } from 'node:timers/promises'
import { apply, name } from '../dsh/index.js'

function entry(id, pkg = 'example-plugin') {
  return {
    id: 'include:' + id, options: { id, name: pkg }, fiber: {}, calls: 0,
    async update({disabled}) {
      this.calls++
      this.options.disabled = disabled
      if (this.hook) await this.hook(disabled)
      this.fiber = disabled ? undefined : {}
    },
  }
}
function mount(t, state) {
  const old = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'manager-test-'))
  const dir = join(home,'profiles','demo')
  const file = join(dir,'.plugin-manager','state.json')
  process.env.DSH_HOME = home
  mkdirSync(dir, {recursive:true})
  writeFileSync(join(dir,'package.json'), JSON.stringify({dependencies:{'example-plugin':'1','@deepseek-ai/dsh-base':'1'}}))
  if (state !== undefined) {
    mkdirSync(join(dir,'.plugin-manager'))
    writeFileSync(file, typeof state === 'string' ? state : JSON.stringify({disabled:state}))
  }
  const item = entry('demo')
  const system = entry('system','@deepseek-ai/dsh-base')
  const self = entry('plugin-manager',name)
  const nested = entry('demo')
  nested.id = 'include:parent:demo'
  const entries = [nested, system, item, self]
  const routes = {}
  let replay,dispose
  const ctx = {
    inject(_,fn) {fn(ctx)},
    on(_,fn) {replay=fn;return ()=>{replay=null}},
    effect(fn) {dispose=fn()},
    loader:{entries:()=>entries},
    webServer:{register({path,handler}){routes[path.split('/').pop()]=handler}},
  }
  apply(ctx,{profile:'demo'})
  t.after(()=>{
    dispose()
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(home,{recursive:true,force:true})
  })
  async function call(key, body, headers={}, method=key==='list'?'GET':'POST') {
    const req=Readable.from([JSON.stringify(body??{})])
    req.method=method
    req.headers={host:'localhost:8888','x-dsh-plugin':name,'content-type':'application/json',
      ...(method==='POST'?{origin:'http://localhost:8888'}:{}),...headers}
    const result={}
    await routes[key](req,{writeHead(code){result.code=code},end(text){result.body=JSON.parse(text)}})
    return result
  }
  return {call,entries,item,system,nested,self,dir,file,replay:()=>replay?.(),dispose}
}
const off={id:'demo',enabled:false}
test('列表不返回磁盘路径，只切换顶层，重置恢复，写入无残留临时文件',async t=>{
  const a=mount(t)
  const r=await a.call('list')
  assert.equal(r.body.profile,undefined)
  assert.equal(r.body.plugins.length,3)
  assert.equal((await a.call('toggle',off)).code,200)
  assert.equal(a.item.fiber,undefined)
  assert.equal(a.nested.calls,0)
  assert.deepEqual(JSON.parse(readFileSync(a.file)),{disabled:['demo']})
  assert.equal((await a.call('reset')).code,200)
  assert.ok(a.item.fiber)
  assert.deepEqual(readdirSync(join(a.dir,'.plugin-manager')),['state.json'])
  assert.deepEqual(JSON.parse(readFileSync(a.file)),{disabled:[]})
})
test('校验来源、标记、方法、JSON、布尔值和大小',async t=>{
  const a=mount(t)
  assert.equal((await a.call('list',{}, {origin:'https://example.invalid'})).code,403)
  assert.equal((await a.call('reset',{}, {'x-dsh-plugin':undefined})).code,403)
  assert.equal((await a.call('reset',{}, {origin:undefined})).code,403)
  assert.equal((await a.call('toggle',off,{},'GET')).code,405)
  assert.equal((await a.call('toggle',off,{'content-type':'text/plain'})).code,415)
  for(const body of [{...off,enabled:'false'},[],{...off,pad:'x'.repeat(5000)}]) {
    assert.equal((await a.call('toggle',body)).code,400)
  }
  assert.equal(a.item.calls,0)
})
test('历史状态只恢复可管理项，核心和自身保持只读',async t=>{
  const a=mount(t,['system','plugin-manager','demo','absent'])
  await wait(80)
  assert.equal(a.item.fiber,undefined)
  for(const id of ['plugin-manager','system','absent']) assert.equal((await a.call('toggle',{...off,id})).code,403)
  await a.call('reset')
  assert.equal(a.system.calls+a.self.calls,0)
  assert.ok(a.item.fiber)
})
test('组内更新失败时回滚，未写状态，错误不包含内部信息',async t=>{
  const a=mount(t)
  const children=[entry('one'),entry('two')]
  a.item.options.group=true
  a.item.subtree={entries:()=>children}
  children[1].hook=value=>{if (value) throw Error('synthetic-details')}
  const r=await a.call('toggle',off)
  assert.equal(r.code,502)
  assert.ok(!JSON.stringify(r.body).includes('synthetic-details'))
  assert.ok(children.every(x=>x.fiber))
  assert.equal(existsSync(a.file),false)
})
test('写盘失败恢复运行状态',async t=>{
  const a=mount(t)
  writeFileSync(join(a.dir,'.plugin-manager'),'blocked')
  assert.equal((await a.call('toggle',off)).code,502)
  assert.ok(a.item.fiber)
})
test('写入中拒绝并发重置',async t=>{
  const a=mount(t)
  a.item.hook=()=>wait(30)
  const first=a.call('toggle',off)
  assert.equal((await a.call('reset')).code,409)
  assert.equal((await first).code,200)
})
test('外部改动不被覆盖',async t=>{
  const a=mount(t,[])
  writeFileSync(a.file,JSON.stringify({disabled:['other']}))
  assert.equal((await a.call('toggle',off)).code,502)
  assert.ok(a.item.fiber)
  assert.deepEqual(JSON.parse(readFileSync(a.file)).disabled,['other'])
})
test('破损记录进入只读，不覆写原文件',async t=>{
  const a=mount(t,'{')
  assert.equal((await a.call('list')).body.readOnly,true)
  assert.equal((await a.call('reset')).code,503)
  assert.equal(readFileSync(a.file,'utf8'),'{')
})
test('卸载清理启动任务，拒绝越界配置名',async t=>{
  const a=mount(t,['demo'])
  a.dispose()
  await wait(50)
  assert.equal(a.item.calls,0)
  assert.throws(()=>apply({}, {profile:'../other'}),/配置名称/)
})
test('Cordis 4.1 retains disposed fibers with null uid and replaces them on enable',async t=>{
  const a=mount(t)
  let ready=false
  a.item.fiber={uid:99}
  a.item.update=async function({disabled}){
    this.options.disabled=disabled
    if (disabled) this.fiber.uid=null
    else this.fiber={uid:100,async await(){ready=true}}
  }
  assert.equal((await a.call('toggle',off)).code,200)
  assert.equal((await a.call('list')).body.plugins.find(p=>p.id==='demo').enabled,false)
  assert.equal((await a.call('toggle',{...off,enabled:true})).code,200)
  assert.ok(ready)
  assert.equal(a.item.fiber.uid,100)
})
test('同一包中的合法补丁可识别，越界声明不读',async t=>{
  const a=mount(t)
  const dep=join(a.dir,'node_modules','example-plugin')
  mkdirSync(dep,{recursive:true})
  a.item.options.name='user-addon'
  const patch="- insert:\n    - id: 'demo'\n"
  writeFileSync(join(a.dir,'other.yml'),patch)
  writeFileSync(join(dep,'package.json'),JSON.stringify({dsh:{bundle:{patch:'../../other.yml'}}}))
  assert.equal((await a.call('toggle',off)).code,403)
  writeFileSync(join(dep,'package.json'),'{}')
  writeFileSync(join(dep,'cordis.patch.yml'),patch)
  assert.equal((await a.call('toggle',off)).code,200)
})

test('分组恢复时保留原本独立关闭的子项',async t=>{
  const a=mount(t)
  const first=entry('first'),second=entry('second')
  second.fiber=undefined
  second.options.disabled=true
  a.item.options.group=true
  a.item.subtree={entries:()=>[first,second]}
  assert.equal((await a.call('toggle',off)).code,200)
  assert.deepEqual(JSON.parse(readFileSync(a.file)).skipped,{demo:['second']})
  assert.equal((await a.call('reset')).code,200)
  assert.ok(first.fiber)
  assert.equal(second.fiber,undefined)
  assert.equal(second.calls,0)
})
test('缺失的同名顶层条目、歧义 ID 与非本机请求均不改变状态',async t=>{
  const a=mount(t)
  a.entries.push(entry('demo'))
  assert.equal((await a.call('toggle',off)).code,403)
  assert.equal((await a.call('list',{}, {host:'host.invalid'})).code,403)
  assert.equal(a.item.calls,0)
})
