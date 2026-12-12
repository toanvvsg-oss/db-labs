// Run in the disposable course pod. Each start resets the learner's practice DB.
const assert = require('node:assert/strict')
const base = 'http://127.0.0.1:8710/api/'
async function request(route, body, expected=200, headers={}) {
  const response = await fetch(base+route, body ? {
    method: 'POST', headers: {'Content-Type':'application/json','X-Lab':'1',...headers},
    body: JSON.stringify(body), signal: AbortSignal.timeout(25000)
  } : {})
  const text = await response.text()
  if (expected===400) assert.ok(response.status>=400 && response.status<500, route+' '+text)
  else assert.equal(response.status,expected,route+' '+text)
  return response.ok ? JSON.parse(text) : null
}
async function test() {
  const courses = await request('workshops')
  const failures = []
  for(const [track,lessons] of Object.entries(courses)){
    for(const lesson of lessons){
      if(lesson.mode==='model') continue
      const key = track+'-'+lesson.id
      const call=(action,body={})=>request(lesson.mode+'/'+action,{key,...body})
      const output=[]
      try {
        await call('start',{seed:'invalid'})
        assert.equal((await call('check',{checkSql:'SELECT true'})).passed,false)
        for(const cmd of lesson.commands){
          const reply=await call('run',{session:cmd.session,code:cmd.code})
          output.push(reply.output.slice(-260))
        }
        let check=await call('check')
        if(!check.passed && lesson.mode==='pg'){
          await new Promise(resolve=>setTimeout(resolve,1200))
          check=await call('check')
        }
        assert.equal(check.passed,true,check.output)
        console.log('PASS',key,lesson.title)
      } catch(e) {
        console.error('FAIL',key,e.message,output.slice(-3))
        failures.push(key)
      }
    }
  }
  assert.deepEqual(failures,[])
  const guides = await request('guides')
  assert.equal(guides.postgres.length,6)
  assert.equal(guides.cnpg.length,10)
  await request('guides',{id:1},400)
  console.log('PASS 16 read-only PostgreSQL guides')
  const lessons = await request('lessons')
  assert.deepEqual(lessons.map(x=>x.id),[1,2,3,4,5,6,7,8])
  await request('start',{id:0},400)
  await request('start',{id:1},400,{'X-Lab':''})
  await request('start',{id:1},400,{Origin:'https://example.org'})
  for (const {id,answer,title} of lessons) {
    await request('start',{id})
    assert.equal((await request('check',{id})).passed,false)
    if (id===1) {
      await request('run',{id:2,code:'1'},400)
      const query = await request('run',{id,code:'db.getName()'})
      assert.match(query.output,/practice/)
    }
    const run = await request('run',{id,code:answer})
    const check = await request('check',{id})
    assert.equal(check.passed,true,JSON.stringify({id,run,check}))
    console.log('PASS',id,title)
  }
  await request('start',{id:1})
  assert.equal((await request('check',{id:1})).passed,false)
  console.log('PASS request guards and reset')
}
test().catch(error=>{console.error(error);process.exitCode=1})
