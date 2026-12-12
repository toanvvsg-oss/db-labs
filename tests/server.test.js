'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { test } = require('node:test');
const { createLabServer } = require('../app/server');

const lessonList = [{ id: 1 }, { id: 2 }];

async function fixture(t, startShell) {
  const server = createLabServer({ lessonList, startShell });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  return (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      method,
      path,
      headers: { Host: 'localhost:8710', ...headers },
    }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { data += chunk; });
      response.on('end', () => {
        resolve({ status: response.statusCode, headers: response.headers, data });
      });
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(body);
  });
}

function post(request, path, body, headers = {}) {
  return request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Lab': '1', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('serves only known assets and rejects requests outside the local origin', async t => {
  const request = await fixture(t);
  const catalog = await request('/api/lessons');
  assert.equal(catalog.status, 200);
  assert.deepEqual(JSON.parse(catalog.data), lessonList);
  assert.equal(catalog.headers['access-control-allow-origin'], undefined);
  assert.equal((await request('/')).status, 200);
  assert.equal((await request('/app.css')).status, 200);
  assert.equal((await request('/app.js')).status, 200);
  assert.equal((await request('/app/server.js')).status, 404);
  assert.equal((await request('/', { headers: { Host: 'other.test:8710' } })).status, 403);
  assert.equal((await request('/', { headers: { Origin: 'http://other.test:8710' } })).status, 403);
  assert.equal((await request('/', { headers: { Origin: 'http://localhost:8710' } })).status, 200);
});

test('guards POST requests and bounds command input before starting a shell', async t => {
  const request = await fixture(t, () => assert.fail('unexpected shell'));
  assert.equal((await post(request, '/api/start', { id: 1 }, { 'X-Lab': '0' })).status, 403);
  assert.equal((await post(request, '/api/start', { id: 1 }, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(request, '/api/start', '{')).status, 400);
  assert.equal((await post(request, '/api/start', { id: '1' })).status, 400);
  assert.equal((await post(request, '/api/start', { id: 3 })).status, 400);
  assert.equal((await post(request, '/api/run', { id: 1, code: '  ' })).status, 400);
  assert.equal((await post(request, '/api/run', { id: 1, code: 'let x = [' })).status, 400);
  assert.equal((await post(request, '/api/run', { id: 1, code: 'a'.repeat(17 * 1024) })).status, 413);
  assert.equal((await post(request, '/api/start', 'a'.repeat(25 * 1024))).status, 413);
  assert.equal((await post(request, '/api/check', { id: 1 })).status, 409);
});

test('serializes shell commands and replaces the shell on reset', async t => {
  const calls = [];
  let unblock;
  const blocked = new Promise(resolve => { unblock = resolve; });
  let notifyStarted;
  const runStarted = new Promise(resolve => { notifyStarted = resolve; });
  const request = await fixture(t, id => {
    calls.push(['start', id]);
    return {
      async execute(code, options) {
        calls.push(['execute', id, code]);
        if (code === 'db.orders.find()\nresult') {
          notifyStarted();
          await blocked;
        }
        const output = code || 'ready';
        return options.check ? { output, passed: true } : { output };
      },
      async stop() {
        calls.push(['stop', id]);
      },
    };
  });

  const start = await post(request, '/api/start', { id: 1 });
  assert.deepEqual(JSON.parse(start.data), { output: 'ready' });
  const running = post(request, '/api/run', { id: 1, code: 'db.orders.find()\nresult' });
  await runStarted;
  const checking = post(request, '/api/check', { id: 1 });
  unblock();
  assert.deepEqual(JSON.parse((await running).data), { output: 'db.orders.find()\nresult' });
  assert.deepEqual(JSON.parse((await checking).data), { output: 'ready', passed: true });
  assert.equal((await post(request, '/api/start', { id: 2 })).status, 200);
  assert.equal((await post(request, '/api/run', { id: 1, code: 'db.getName()' })).status, 409);
  assert.deepEqual(calls, [
    ['start', 1],
    ['execute', 1, ''],
    ['execute', 1, 'db.orders.find()\nresult'],
    ['execute', 1, undefined],
    ['stop', 1],
    ['start', 2],
    ['execute', 2, ''],
  ]);
});

test('guides map to real labs with valid quizzes and no shell actions', async t => {
  const { existsSync } = require('node:fs');
  const { join } = require('node:path');
  const request = await fixture(t, () => assert.fail('unexpected shell'));
  const response = await request('/api/guides');
  assert.equal(response.status, 200);
  const guides = JSON.parse(response.data);
  for (const [key, count] of [['postgres', 6], ['cnpg', 10]]) {
    assert.equal(guides[key].length, count);
    for (const [i, entry] of guides[key].entries()) {
      assert.equal(entry.id, i + 1);
      assert.ok(Number.isInteger(entry.minutes) && entry.minutes > 0);
      for (const field of ['title','summary','level','diagram','predict','example','observe','question','why','source']) {
        assert.ok(entry[field]?.trim(), key + ' ' + entry.id + ' ' + field);
      }
      for (const list of [entry.explain,entry.steps,entry.choices]) {
        assert.ok(Array.isArray(list) && list.length && list.every(line => line.trim()));
      }
      assert.ok(entry.choices.length >= 2 && new Set(entry.choices).size === entry.choices.length);
      assert.ok(Number.isInteger(entry.correct) && entry.choices[entry.correct]);
      if (key === 'cnpg') {
        assert.ok(entry.source.startsWith('postgres-cnpg/labs/' + String(i + 1).padStart(2,'0') + '-'));
        assert.ok(existsSync(join(__dirname, '..', entry.source)));
      }
    }
  }
  assert.equal((await post(request,'/api/guides',{id:1})).status,404);
  assert.equal((await post(request,'/api/start',{id:'cnpg-1'})).status,400);
  assert.equal((await request('/postgres-cnpg/lib/common.sh')).status,404);
});

test('deep lessons include real excerpts, exercises and independent checks', async t => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const request = await fixture(t);
  const {cnpg} = JSON.parse((await request('/api/guides')).data);
  for (const guide of cnpg) {
    assert.ok(guide.sections.length >= 4);
    assert.ok(guide.sections.every(part => part.title && part.body.length));
    assert.ok(guide.exercise.prompt && guide.exercise.hint && guide.exercise.solution);
    assert.equal(guide.checks.length, 2);
    for (const q of guide.checks) {
      assert.ok(q.question && q.why && q.choices.length >= 2 && q.choices[q.correct]);
    }
    assert.equal('postgres-cnpg/' + guide.sources[0].file, guide.source);
    for (const src of guide.sources) {
      const text = readFileSync(join(__dirname,'../postgres-cnpg',src.file),'utf8');
      assert.ok(text.split('\n').slice(src.first - 1).join('\n').startsWith(src.text),src.title);
      assert.ok(src.text.length > 100);
    }
  }
  for (const path of ['/figures.js','/figures.css']) assert.equal((await request(path)).status,200);
});

test('workshops expose instructions without backend checks or executable seed data',async t=>{
  const request = await fixture(t,()=>assert.fail('unexpected shell'));
  const curriculum = JSON.parse((await request('/api/workshops')).data);
  assert.deepEqual(Object.keys(curriculum).sort(),['advanced','compare','incidents','internals','sql','streams']);
  for (const [track,lessons] of Object.entries(curriculum)) {
    assert.ok(lessons.length>=5);
    for(const [i,l] of lessons.entries()){
      const key=track+'-'+l.id;
      assert.equal(l.id,i+1,key);
      assert.ok(l.explain.length && l.states.length>=2 && l.nodes.length>=3,key);
      assert.ok(l.states.every(s=>s.label && s.detail && l.nodes[s.active]),key);
      assert.ok(l.choices[l.correct] && l.question && l.why && l.solution && l.hint,key);
      if(l.mode!=='model') assert.ok(l.commands?.length,key);
      for(const field of ['seed','verify','checkSql','checkMongo']) assert.ok(!(field in l),key);
    }
  }
  for(const path of ['/api/pg/start','/api/redis/start','/api/mongo/start']) {
    assert.equal((await post(request,path,{key:'compare-1'})).status,400);
    assert.equal((await post(request,path,{key:'sql-1'},{Origin:'http://example.org'})).status,403);
  }
});
