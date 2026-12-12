// UI regression with an in-memory shell double. tests/course.cjs covers live mongosh.
import { createLabServer } from '../app/server.js'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import lessons from '../mongodb/lessons/lessons.json' with { type: 'json' }
let shellStarts = 0
const server = createLabServer({startShell(id) {
  shellStarts++
  let passed = false
  return {
    execute(code, opts) {
      if (opts?.check) return {passed, output: passed ? 'PASS' : 'Try again'}
      passed = code === lessons[id-1].answer
      return {output:code ? 'Executed' : 'Ready'}
    },
    stop() {}
  }
}})
server.listen(8710,'127.0.0.1')
const PORT = 9347
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms))
// Chromium harness adapted from platform-labs/tests/e2e.mjs
const chrome = spawn("/usr/bin/chromium", [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
  `--remote-debugging-port=${PORT}`, "--user-data-dir=/tmp/profile",
  "--no-first-run", "--window-size=1440,900", "about:blank",
], { stdio: "ignore" });
let ws, seq = 0;
const pending = new Map(), pageErrors = [];
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error("timeout: " + method)); } }, 20000).unref();
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
async function expect(expr) {
  for(let i=0;i<80;i++){
    if(await evaluate(expr)) return
    await sleep(50)
  }
  throw Error(expr+' failed. '+await evaluate('document.body.innerText'))
}
const click = label => evaluate(`[...document.querySelectorAll("button")].find(b=>b.textContent===${JSON.stringify(label)}).click()`)
const navigate = hash => evaluate(`document.querySelector('a[href="${hash}"]').click()`)
const expectProgress = (track, total, complete) => expect(
  `document.querySelector('#progress-${track}')?.max===${total} && document.querySelector('#progress-${track}')?.value===${complete}`
)
const expectTitle = title => expect(`document.querySelector('h1')?.textContent===${JSON.stringify(title)}`)
const choose = answer => evaluate(`document.querySelector('.quiz input[value="${answer}"]').click()`)
const tracks = ['postgres', 'cnpg']
const sqlCalls = []
let blockedRequest;
let checkedSql = false;
const sqlUnlock = 'COMMIT;';
const sqlWait = 'SELECT * FROM accounts FOR UPDATE;';
const fullProgress = track => evaluate(`document.querySelector('#progress-${track}').value`);
const visit = async (track, lesson) => {
  await evaluate(`location.hash = ${JSON.stringify(`${track}-${lesson.id}`)}`);
  await expectTitle(lesson.title);
};
async function chooseWorkshop(answer) {
  await evaluate(`(() => {
    const quiz = document.querySelector('.ws-quiz');
    quiz.querySelector('input[value="${answer}"]').click();
    quiz.querySelector('button[type=submit]').click();
  })()`);
}
async function mockSql({requestId, request}) {
  const action = new URL(request.url).pathname.split('/').at(-1);
  const input = JSON.parse(request.postData);
  assert.equal(request.method, 'POST');
  assert.ok(Object.entries(request.headers).some(([key,value]) => key.toLowerCase() === 'x-lab' && value === '1'));
  assert.match(input.key, /^sql-\d+$/);
  sqlCalls.push({action, ...input});
  const result = (id, body) => send('Fetch.fulfillRequest', {
    requestId: id, responseCode: 200,
    responseHeaders: [{name:'Content-Type', value:'application/json'}],
    body: Buffer.from(JSON.stringify(body)).toString('base64'),
  });
  if (action==='start') {
    checkedSql=false;
    return result(requestId,{output:'Mock SQL ready'});
  }
  if (action==='check') return result(requestId,{passed:checkedSql, output:checkedSql?'Verified rows':'Apply both SQL commands first'});
  if (input.session==='B') {
    assert.equal(input.code, sqlWait);
    blockedRequest = requestId;
    return;
  }
  assert.equal(input.session, 'A');
  assert.equal(input.code, sqlUnlock);
  assert.ok(blockedRequest);
  checkedSql=true;
  await result(requestId,{output:'A committed'});
  await result(blockedRequest,{output:'B lock acquired'});
  blockedRequest=undefined;
}
const enterSql = (session, code) => evaluate(`(() => {
  const terminal=document.querySelector('.ws-terminal[data-session="${session}"]');
  const input=terminal.querySelector('.ws-input');
  input.value=${JSON.stringify(code)};
  input.dispatchEvent(new Event('input'));
  terminal.querySelector('.ws-run').click();
})()`);
const expectNoOverflow = () => expect('document.documentElement.clientWidth === 320 && document.documentElement.scrollWidth <= 321');
async function assertWorkshopDiagram(lesson) {
  await expect('document.querySelector(".ws-diagram svg") && !document.querySelector("pre.diagram")');
  const count=await evaluate('document.querySelectorAll(".ws-state").length');
  assert.equal(count,lesson.states.length);
  await evaluate('document.querySelector(".ws-state:last-child").click()');
  await expect(`document.querySelector('.ws-diagram').dataset.state==='${count-1}' && document.querySelector('.ws-state:last-child').getAttribute('aria-pressed')==='true' && document.querySelectorAll('.ws-state[aria-pressed=true]').length===1`);
  assert.equal(await evaluate('document.querySelector(".ws-state-detail").textContent'),lesson.states.at(-1).detail);
  const clipped=await evaluate(`[...document.querySelectorAll('.ws-diagram svg text')].filter(t=>{
    const box=t.getBBox(), view=t.ownerSVGElement.viewBox.baseVal
    return box.x < -1 || box.y < -1 || box.x+box.width>view.width+1 || box.y+box.height>view.height+1
  }).map(t=>t.textContent)`);
  assert.deepEqual(clipped,[],'Workshop SVG clipping in '+lesson.title);
}
async function captureProgressExport() {
  return evaluate(`(async () => {
    const createURL=URL.createObjectURL;
    const click=HTMLAnchorElement.prototype.click;
    let filename, backup;
    try {
      URL.createObjectURL=function(blob) {backup=blob;return createURL.call(URL,blob)};
      HTMLAnchorElement.prototype.click=function() {if(this.download) filename=this.download;else click.call(this)};
      document.querySelector('.record-actions button').click();
    } finally {
      URL.createObjectURL=createURL;
      HTMLAnchorElement.prototype.click=click;
    }
    return {filename, data:JSON.parse(await backup.text())};
  })()`);
}
async function importProgress(data) {
  await evaluate(`(() => {
    const picker=document.querySelector('.record-actions input[type=file]');
    const files=new DataTransfer();
    files.items.add(new File([${JSON.stringify(JSON.stringify(data))}],'progress.json',{type:'application/json'}));
    picker.files=files.files;
    picker.dispatchEvent(new Event('change'));
  })()`);
  await expect('document.querySelector(".record-status")?.textContent.includes("Progress merged")');
}
async function studyChecks(guide) {
  if (!guide.checks) return
  for (const [i, q] of guide.checks.entries()) {
    await evaluate(`(() => {
      const quiz = document.querySelectorAll('.quiz')[${i+1}]
      quiz.querySelector('input[value="${q.correct}"]').click()
      quiz.querySelector('button').click()
    })()`)
    await expect(`document.querySelectorAll('.quiz-feedback')[${i+1}]?.dataset.state==="pass"`)
  }
}
async function figures(guide) {
  await expect('document.querySelector(".cnpg-figure svg") && !document.querySelector("pre.diagram")')
  const stages = await evaluate('document.querySelectorAll(".cnpg-stage").length')
  assert.ok(stages>=2)
  for (let i=0;i<stages;i++) {
    await evaluate(`document.querySelectorAll('.cnpg-stage')[${i}].click()`)
    await expect(`document.querySelector('.cnpg-figure').dataset.stage==='${i}' && document.querySelectorAll('.cnpg-stage[aria-pressed=true]').length===1`)
    const problems=await evaluate(`[...document.querySelectorAll('.cnpg-figure svg text')].filter(t=>{
      const box=t.getBBox(), view=t.ownerSVGElement.viewBox.baseVal
      return box.x < -1 || box.y < -1 || box.x+box.width>view.width+1 || box.y+box.height>view.height+1
    }).map(t=>t.textContent)`)
    assert.deepEqual(problems,[], 'SVG clipping '+guide.id+' stage '+i+' '+problems)
  }
  if (guide.id===8) await expect('document.querySelector(".cnpg-detail").textContent.includes("0.557")')
  if ([4,8].includes(guide.id)) {
    const initial=await evaluate('document.querySelector(".lab-model output").textContent')
    await evaluate('{const el=document.querySelector(".lab-model input");el.value=6;el.dispatchEvent(new Event("input"))}')
    assert.notEqual(await evaluate('document.querySelector(".lab-model output").textContent'),initial)
  }
  await evaluate('document.querySelector(".study-source details").open=true')
  await expect('document.querySelector(".study-source pre").textContent.includes("require_lab_context")')
}

try {
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === "page"); } catch { await sleep(200); }
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
    else if (m.method === "Fetch.requestPaused") { mockSql(m.params).catch(error => pageErrors.push(error.message)); }
    else if (m.method === "Page.javascriptDialogOpening") { send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {}); }
    else if (m.method === "Runtime.exceptionThrown") pageErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") pageErrors.push(m.params.args.map((a) => a.value || a.description).join(" "));
  };
  await send("Page.enable"); await send("Runtime.enable");
  const origin = 'http://127.0.0.1:8710'
  const response = await fetch(`${origin}/api/guides`)
  assert.equal(response.status, 200)
  const guides = await response.json()
  const workshopsResponse=await fetch(`${origin}/api/workshops`);
  assert.equal(workshopsResponse.status,200);
  const workshops=await workshopsResponse.json();
  const firstGuide = Object.fromEntries(tracks.map(track => [track, [...guides[track]].sort((a, b) => a.id - b.id)[0]]))

  await send('Page.navigate', {url: origin})
  await expectTitle('Database Labs')
  await expect('document.body.innerText.includes("Database Fundamentals") && document.body.innerText.includes("Engine Comparisons")')
  await expectProgress('mongodb', lessons.length, 0)

  for (const track of tracks) {
    const guide = firstGuide[track]
    const incorrect = guide.choices.findIndex((_, index) => index !== guide.correct)
    assert.ok(incorrect >= 0)
    await navigate(`#${track}`)
    await expectProgress(track, guides[track].length, 0)
    await navigate(`#${track}-${guide.id}`)
    await expectTitle(guide.title)
    await expect('document.querySelector(".quiz") && !document.querySelector(".bench")')
    await choose(incorrect)
    await click('Check answer')
    await expect('document.querySelector(".quiz-feedback")?.dataset.state === "fail"')
    await navigate(`#${track}`)
    await expectProgress(track, guides[track].length, 0)
    await navigate(`#${track}-${guide.id}`)
    await expectTitle(guide.title)
    await choose(guide.correct)
    await click('Check answer')
    if (guide.checks) await expect('document.querySelector(".done-label").hidden')
    await studyChecks(guide)
    await expect('document.querySelector(".quiz-feedback")?.dataset.state === "pass" && !document.querySelector(".done-label").hidden')
    await navigate('#catalog')
    await expectTitle('Database Labs')
    await expectProgress(track, guides[track].length, 1)
    console.log('PASS guide quiz', track)
  }
  assert.equal(shellStarts, 0)

  for (const lesson of lessons) {
    await navigate('#mongodb')
    await expectTitle('MongoDB practice')
    await navigate(`#lesson-${lesson.id}`)
    await expect('document.querySelector(".bench-status")?.textContent === "Ready"')
    await click('Check work')
    await expect('document.body.innerText.includes("Try again")')
    await evaluate('document.querySelectorAll("details").forEach(d=>d.open=true)')
    await click('Put answer in terminal')
    await click('Run')
    await expect('document.querySelector(".transcript").innerText.includes("Executed")')
    if (lesson.id === 1) {
      await navigate('#catalog')
      await expectTitle('Database Labs')
      await navigate('#postgres')
      await expectTitle('PostgreSQL Fundamentals')
      await navigate(`#postgres-${firstGuide.postgres.id}`)
      await expectTitle(firstGuide.postgres.title)
      await evaluate('location.hash = "lesson-1"')
      await expect('document.querySelector(".transcript")?.innerText.includes("Executed")')
      assert.equal(shellStarts, 1)
    }
    await click('Check work')
    await expect('document.body.innerText.includes("Passed. Lesson complete.")')
    await click('Reset lab')
    await expect('document.querySelector(".bench-status")?.textContent === "Ready" && !document.querySelector(".transcript").innerText.includes("Executed")')
    await navigate('#catalog')
    await expectProgress('mongodb', lessons.length, lesson.id)
    console.log('PASS live UI', lesson.id)
  }
  await send('Page.reload')
  await expectProgress('mongodb', lessons.length, lessons.length)
  for (const track of tracks) await expectProgress(track, guides[track].length, 1)
  console.log('PASS saved progress')

  await send('Emulation.setDeviceMetricsOverride', {width: 320, height: 700, deviceScaleFactor: 1, mobile: true})
  await expectNoOverflow()
  for (const track of tracks) {
    await navigate(`#${track}`)
    await expectProgress(track, guides[track].length, 1)
    await expectNoOverflow()
    for (const guide of guides[track]) {
      await evaluate(`location.hash = '${track}-${guide.id}'`)
      await expectTitle(guide.title)
      await expectNoOverflow()
      if (track==="cnpg") await figures(guide)
      await choose(guide.correct)
      await click('Check answer')
      await studyChecks(guide)
      await expect('document.querySelector(".quiz-feedback")?.dataset.state === "pass"')
      await expectNoOverflow()
    }
    await navigate('#catalog')
    await expectTitle('Database Labs')
    await expectProgress(track, guides[track].length, guides[track].length)
  }
  await evaluate('location.hash = "lesson-8"')
  await expect('document.querySelector(".bench-status")?.textContent === "Ready"')
  await expectNoOverflow()
  console.log('PASS legacy mobile layouts')

  await visit('internals',workshops.internals[1]);
  await expect('document.querySelector("[data-btree]")');
  for (const phase of ['overflow','split','route']) {
    await evaluate('document.querySelector(".btree-step").click()');
    await expect('document.querySelector("[data-btree]").dataset.phase==="'+phase+'"');
    await expectNoOverflow();
  }
  await evaluate('document.querySelector(".btree-scan").click()');
  await expect('/20.*25.*30/.test(document.querySelector(".btree-status").textContent)');
  console.log('PASS B-tree split and range scan');
  let incidentNoteLesson;
  const savedNote='Evidence: replay position advanced after restart.\nCheck the consumer checkpoint next.';
  const expectedCounts={};
  for (const [track,catalog] of Object.entries(workshops)) {
    const modeled=catalog.filter(lesson=>lesson.mode==='model');
    expectedCounts[track]=modeled.length;
    for (const [index,lesson] of modeled.entries()) {
      await visit(track,lesson);
      await expect('document.querySelector(".workshop[data-mode=model]") && !document.querySelector(".ws-terminal")');
      await assertWorkshopDiagram(lesson);
      if (index===0) {
        const wrong=lesson.choices.findIndex((_,i)=>i!==lesson.correct);
        await chooseWorkshop(wrong);
        await expect('document.querySelector(".ws-quiz-feedback").dataset.state==="fail" && document.querySelector(".ws-completed").hidden');
      }
      if (track==='incidents') await expect('document.querySelector(".ws-root-cause").hidden');
      await chooseWorkshop(lesson.correct);
      await expect('document.querySelector(".ws-quiz-feedback").dataset.state==="pass" && !document.querySelector(".ws-completed").hidden');
      if (track==='incidents' && !incidentNoteLesson) {
        incidentNoteLesson=lesson;
        await expect('document.querySelector(".ws-root-cause").hidden');
        await click('Reveal root cause');
        await expect('!document.querySelector(".ws-root-cause").hidden');
        await evaluate(`(() => {
          const input=document.querySelector('.ws-notes-input');
          input.value=${JSON.stringify(savedNote)};
          input.dispatchEvent(new Event('input'));
        })()`);
      }
      await expectNoOverflow();
    }
  }
  assert.ok(incidentNoteLesson);
  assert.ok(expectedCounts.streams>=3);
  console.log('PASS all workshop model quizzes, diagrams, and mobile layouts');

  await send('Emulation.clearDeviceMetricsOverride');
  await send('Fetch.enable',{patterns:[{urlPattern:`${origin}/api/pg/*`}]});
  const sql=workshops.sql.find(lesson=>lesson.mode==='pg');
  assert.ok(sql);
  await visit('sql',sql);
  await expect('document.querySelectorAll(".ws-terminal").length===2 && document.querySelector(".ws-verify").disabled');
  await expect(`(() => {
    const [a,b]=document.querySelectorAll('.ws-terminal');
    return a.getBoundingClientRect().right <= b.getBoundingClientRect().left;
  })()`);
  await click('Start lab');
  await expect('document.querySelectorAll(".ws-terminal-status[data-state=ready]").length===2');
  await click('Check work');
  await expect('document.querySelector(".ws-live-feedback").dataset.state==="fail" && document.querySelector(".ws-completed").hidden');
  const guided=sql.commands.find(command=>command.session==='A');
  assert.ok(guided);
  await evaluate('document.querySelector(".ws-stage-command[data-session=A]").click()');
  await expect(`document.querySelector('.ws-input[data-session=A]').value===${JSON.stringify(guided.code)}`);
  await enterSql('B',sqlWait);
  await expect('document.querySelector(".ws-terminal[data-session=B] .ws-terminal-status").dataset.state==="busy"');
  for (let retry=0;retry<80&&!blockedRequest;retry++) await sleep(25);
  assert.ok(blockedRequest,'Session B reached the mocked server before Session A released it');
  await enterSql('A',sqlUnlock);
  await expect('document.querySelector(".ws-terminal[data-session=A] .ws-output").textContent.includes("A committed") && document.querySelector(".ws-terminal[data-session=B] .ws-output").textContent.includes("B lock acquired")');
  await click('Check work');
  await expect('document.querySelector(".ws-live-feedback").dataset.state==="pass" && !document.querySelector(".ws-completed").hidden');
  assert.deepEqual(sqlCalls.map(({action,session})=>[action,session]),[['start',undefined],['check',undefined],['run','B'],['run','A'],['check',undefined]]);
  expectedCounts.sql++;
  await send('Fetch.disable');
  await send('Emulation.setDeviceMetricsOverride',{width:320,height:700,deviceScaleFactor:1,mobile:true});
  await expectNoOverflow();
  await expect(`(() => {
    const [a,b]=document.querySelectorAll('.ws-terminal');
    return a.getBoundingClientRect().bottom <= b.getBoundingClientRect().top;
  })()`);
  console.log('PASS dual SQL terminals and live completion');

  await navigate('#catalog');
  await expectTitle('Database Labs');
  assert.equal(await fullProgress('mongodb'),lessons.length);
  for (const [track,count] of Object.entries(expectedCounts)) await expectProgress(track,workshops[track].length,count);
  const {filename,data}=await captureProgressExport();
  assert.match(filename,/^database-labs-\d{4}-\d{2}-\d{2}\.json$/);
  assert.equal(data.format,'db-labs/1');
  assert.equal(data.tracks.incidents.notes[incidentNoteLesson.id],savedNote);
  assert.ok(data.tracks.sql.completed.includes(sql.id));
  assert.deepEqual(data.tracks.mongodb.completed,lessons.map(lesson=>lesson.id));
  await evaluate('localStorage.clear()');
  await send('Page.reload');
  await expectProgress('mongodb',lessons.length,0);
  await expectProgress('incidents',workshops.incidents.length,0);
  await importProgress(data);
  await expectProgress('mongodb',lessons.length,lessons.length);
  for (const track of tracks) await expectProgress(track,guides[track].length,guides[track].length);
  for (const [track,count] of Object.entries(expectedCounts)) await expectProgress(track,workshops[track].length,count);
  await visit('incidents',incidentNoteLesson);
  assert.equal(await evaluate('document.querySelector(".ws-notes-input").value'),savedNote);
  await expect('!document.querySelector(".ws-completed").hidden');
  await expectNoOverflow();
  await evaluate(`(() => {
    const input = document.querySelector('.ws-notes-input');
    input.value='Newer observation';
    input.dispatchEvent(new Event('input'));
  })()`);
  await navigate('#catalog');
  await expectTitle('Database Labs');
  data.tracks.mongodb.completed = [1];
  await importProgress(data);
  await importProgress(data);
  assert.equal(await fullProgress('mongodb'),lessons.length);
  await visit('incidents',incidentNoteLesson);
  assert.equal(await evaluate('document.querySelector(".ws-notes-input").value'),'Newer observation\n\nImported notes\n'+savedNote);
  console.log('PASS progress restore and repeated merge with newer notes');
  assert.deepEqual(pageErrors,[])
} finally {
  ws?.close()
  chrome.kill()
  server.close()
}
