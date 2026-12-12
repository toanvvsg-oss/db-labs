'use strict';

const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { Script } = require('node:vm');

const port = 8710;
const hosts = new Set(['localhost:8710', '127.0.0.1:8710']);
const maxBodyBytes = 24 * 1024;
const maxCodeBytes = 16 * 1024;
const maxOutputBytes = 64 * 1024;
const maxActions = 8;
const startupTimeout = 15_000;
const commandTimeout = 10_000;
const courseRoot = join(__dirname, '..', 'mongodb', 'lessons');

class LabError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function launchShell(id, exercise) {
  const nonce = randomBytes(16).toString('hex');
  const write = '__labPrint' + nonce;
  const setup = [
    'if (!db.dropDatabase().ok) throw Error("Could not reset practice");',
    exercise ? 'globalThis.result=null; '+exercise.seed+'; globalThis.check = function(){return !!('+exercise.checkMongo+');};' :
    'if (!load(' + JSON.stringify(join(courseRoot, 'course.js')) + ')) throw Error("Could not load lesson");',
    'const ' + write + ' = print;',
    'prompt = () => "";',
    'void 0;',
  ].join(' ');
  const child = spawn('mongosh', [
    'mongodb://127.0.0.1:27017/'+(exercise ? 'workshop' : 'practice')+'?directConnection=true&serverSelectionTimeoutMS=5000',
    '--quiet', '--norc', '--eval', setup, '--shell',
  ], {
    cwd: courseRoot,
    env: { ...process.env, LESSON: String(id), NO_COLOR: '1', TERM: 'dumb' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let closed = false;
  let pending;
  const done = new Promise(resolve => {
    child.once('close', () => {
      closed = true;
      pending?.fail(new LabError(502, 'mongosh exited. Start the lesson again.'));
      resolve();
    });
  });

  function failShell(error) {
    pending?.fail(error);
    child.kill('SIGKILL');
  }

  child.on('error', () => {
    closed = true;
    failShell(new LabError(502, 'Could not start mongosh.'));
  });
  child.stdin.on('error', () => {
    failShell(new LabError(502, 'mongosh input closed. Start the lesson again.'));
  });
  child.stdout.setEncoding('utf8').on('data', chunk => pending?.collect(chunk));
  child.stderr.setEncoding('utf8').on('data', chunk => pending?.collect(chunk));

  function execute(code, { check = false, timeout = commandTimeout } = {}) {
    if (closed) {
      return Promise.reject(new LabError(409, 'The shell is closed. Start the lesson again.'));
    }

    const marker = '__labEnd' + randomBytes(16).toString('hex');
    const markerLine = write + '(' + JSON.stringify(marker) +
      (check ? ' + String(Boolean(check()))' : '') + ')';
    // A failed check still needs to finish the request. Its normal result has
    // a distinct marker so the shell cannot mistake diagnostic output for PASS.
    const end = check ? marker + '_done' : marker;
    const commands = check
      ? markerLine + '\n' + write + '(' + JSON.stringify(end) + ')\n'
      : (code ? code + '\n' : '') + markerLine + '\n';

    return new Promise((resolve, reject) => {
      let output = '';
      let outputBytes = 0;
      const timer = setTimeout(() => {
        failShell(new LabError(504, 'mongosh timed out. Start the lesson again.'));
      }, timeout);
      function finish() {
        clearTimeout(timer);
        pending = undefined;
      }

      pending = {
        fail(error) {
          finish();
          reject(error);
        },
        collect(chunk) {
          outputBytes += Buffer.byteLength(chunk);
          if (outputBytes > maxOutputBytes) {
            failShell(new LabError(502, 'mongosh output exceeded 64 KiB. Start the lesson again.'));
            return;
          }

          output += chunk;
          const endIndex = output.indexOf(end + '\n');
          if (endIndex < 0) return;
          finish();

          let result = output.slice(0, endIndex);
          const answer = { output: '' };
          if (check) {
            const outcome = result.match(new RegExp(marker + '(true|false)\\n'));
            answer.passed = outcome?.[1] === 'true';
            if (outcome) result = result.replace(outcome[0], '');
          }
          answer.output = result.replace(/\r/g, '').replace(/^(?:\| )+/gm, '').trim();
          resolve(answer);
        },
      };

      child.stdin.write(commands);
    });
  }

  return {
    execute,
    stop() {
      if (!closed) child.kill('SIGKILL');
      return done;
    },
  };
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    function read(chunk) {
      size += chunk.length;
      if (size > maxBodyBytes) {
        request.off('data', read);
        request.resume();
        reject(new LabError(413, 'Request exceeds 24 KiB.'));
        return;
      }
      parts.push(chunk);
    }
    request.on('data', read);
    request.once('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));
      } catch {
        reject(new LabError(400, 'Invalid JSON.'));
      }
    });
    request.once('error', reject);
  });
}

function incompleteCode(code) {
  // With piped input the shell waits for another line after incomplete
  // JavaScript. Avoid feeding the request marker into an unfinished expression.
  try {
    new Script(code);
    return false;
  } catch (error) {
    return error.message === 'Unexpected end of input';
  }
}

function send(response, status, body, contentType = 'application/json; charset=utf-8') {
  response.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  response.end(typeof body === 'object' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body);
}

function createLabServer({
  lessonList = JSON.parse(readFileSync(join(courseRoot, 'lessons.json'), 'utf8')),
  staticRoot = join(__dirname, 'web'),
  startShell = launchShell,
} = {}) {
  const readGuide = name => JSON.parse(readFileSync(
    join(__dirname, '..', 'postgres-cnpg', 'lessons', name + '.json'), 'utf8'
  ));
  const extensions = [...readGuide('deep-a'), ...readGuide('deep-b')];
  const sources = readGuide('sources');
  const guides = {
    postgres: readGuide('postgres'),
    cnpg: readGuide('cnpg').map(guide => {
      const extra = extensions.find(item => item.id === guide.id);
      if (!extra || !sources[guide.id]) throw Error('Missing study material for ' + guide.id);
      return { ...guide, ...extra, sources: sources[guide.id] };
    }),
  };
  const {createPostgres} = require('./postgres');
  const pg = createPostgres();
  const redis = require('./redis').createRedis();
  const curriculum = require('../curriculum/modules');
  const catalog = Object.fromEntries(Object.entries(curriculum).map(([track,lessons]) =>
    [track, lessons.map(({seed,verify,checkSql,checkMongo,...visible})=>visible)]));
  const workshopMap = new Map(Object.entries(curriculum).flatMap(([track,lessons]) =>
    lessons.map(item=>[track+'-'+item.id,item])));
  const lessonIds = new Set(lessonList.map(lesson => lesson.id));
  const assets = new Map([
    ['/btree.js', ['btree.js','text/javascript; charset=utf-8']],
    ['/workshop.js', ['workshop.js','text/javascript; charset=utf-8']],
    ['/progress.js', ['progress.js','text/javascript; charset=utf-8']],
    ['/btree.css', ['btree.css','text/css; charset=utf-8']],
    ['/workshop.css', ['workshop.css','text/css; charset=utf-8']],
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/app.css', ['app.css', 'text/css; charset=utf-8']],
    ['/figures.js', ['figures.js', 'text/javascript; charset=utf-8']],
    ['/figures.css', ['figures.css', 'text/css; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ].map(([url, [file, type]]) => [url, [readFileSync(join(staticRoot, file)), type]]));

  let session, mongoSession;
  let queue = Promise.resolve();
  let actions = 0;

  function enqueue(action) {
    if (actions >= maxActions) throw new LabError(429, 'Too many pending lab actions.');
    actions++;
    const next = queue.then(action);
    queue = next.catch(() => {}).finally(() => { actions--; });
    return next;
  }

  async function handle(request, response) {
    const host = request.headers.host;
    if (!hosts.has(host)) throw new LabError(403, 'Use localhost:8710 to open the lab.');
    if (request.headers.origin !== undefined && request.headers.origin !== 'http://' + host) {
      throw new LabError(403, 'The request must come from the lab page.');
    }

    const route = request.url;
    if (request.method === 'GET') {
      if (route === '/api/workshops') return send(response,200,catalog);
      if (route === '/api/guides') return send(response, 200, guides);
      if (route === '/api/lessons') return send(response, 200, lessonList);
      const asset = assets.get(route);
      if (asset) return send(response, 200, ...asset);
    }

    const workshop = route.match(/^\/api\/(pg|mongo|redis)\/(start|run|check)$/);
    if (request.method !== 'POST' || !workshop && !['/api/start', '/api/run', '/api/check'].includes(route)) {
      throw new LabError(404, 'Route not found.');
    }
    if (request.headers['x-lab'] !== '1') throw new LabError(403, 'Missing X-Lab header.');
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
      throw new LabError(415, 'Send an application/json request.');
    }
    if (Number(request.headers['content-length']) > maxBodyBytes) {
      throw new LabError(413, 'Request exceeds 24 KiB.');
    }

    const body = await readBody(request);
    if (workshop) {
      const [,mode,action]=workshop;
      const key=body?.key;
      const item=workshopMap.get(key);
      if (!item || item.mode!==mode) throw new LabError(400,'Choose a valid exercise.');
      const code=body.code;
      if(action==='run' && (typeof code!=='string'|| !code.trim() || Buffer.byteLength(code)>maxCodeBytes || code.includes('\0'))) {
        throw new LabError(400,'Enter a command of up to 16 KiB.');
      }
      try {
        if (mode==='pg') {
          const result=await pg.handle(route,{key,session:body.session,code,seed:item.seed,checkSql:item.checkSql});
          return send(response,200,result);
        }
        const result=await enqueue(async()=>{
          if (mode==='redis') return redis(action,key,item,code);
          if (action==='start') {
            await mongoSession?.stop();
            mongoSession=undefined;
            const shell=startShell(key,item);
            try {
              await shell.execute('',{timeout:startupTimeout});
              mongoSession={key,...shell};
              return {output:'MongoDB workshop ready. Use db.getCollectionNames() to explore.'};
            } catch(error) { await shell.stop(); throw error; }
          }
          if(mongoSession?.key!==key) throw new LabError(409,'Start this workshop first.');
          if(action==='run' && incompleteCode(code)) throw new LabError(400,'Finish your command first.');
          const reply=await mongoSession.execute(code,{check:action==='check'});
          if(action==='check') reply.output=reply.passed?'Live database check passed.':item.hint;
          return reply;
        });
        return send(response,200,result);
      } catch(error) {
        if(Number.isInteger(error.status) && error.status>=400 && error.status<=599) throw new LabError(error.status,error.message);
        throw error;
      }
    }
    if (!Number.isInteger(body?.id) || !lessonIds.has(body.id)) {
      throw new LabError(400, 'Choose a valid lesson ID.');
    }
    if (route === '/api/run') {
      if (typeof body.code !== 'string' || !body.code.trim()) {
        throw new LabError(400, 'Enter a mongosh command.');
      }
      if (Buffer.byteLength(body.code) > maxCodeBytes) {
        throw new LabError(413, 'Command exceeds 16 KiB.');
      }
      if (incompleteCode(body.code)) {
        throw new LabError(400, 'Finish the multiline command before running it.');
      }
    }

    const result = await enqueue(async () => {
      if (route === '/api/start') {
        await session?.shell.stop();
        session = undefined;
        const shell = startShell(body.id);
        try {
          const result = await shell.execute('', { timeout: startupTimeout });
          session = { id: body.id, shell };
          return result;
        } catch (error) {
          await shell.stop();
          throw error;
        }
      }

      if (body.id !== session?.id) {
        throw new LabError(409, 'That lesson is no longer active. Start it again.');
      }
      return session.shell.execute(body.code, { check: route === '/api/check' });
    });

    return send(response, 200, result);
  }

  const server = createServer({
    headersTimeout: 5_000,
    requestTimeout: 10_000,
    connectionsCheckingInterval: 1_000,
  }, (request, response) => {
    handle(request, response).catch(error => {
      if (!response.destroyed) {
        if (!(error instanceof LabError)) console.error(error);
        send(response, error.status ?? 500, {
          error: error instanceof LabError ? error.message : 'The lab request failed.',
        });
      }
    });
  });
  server.on('close', () => { session?.shell.stop(); mongoSession?.stop(); pg.close(); });
  return server;
}

if (require.main === module) {
  const server = createLabServer();
  server.listen(port, '127.0.0.1', () => {
    console.log('MongoDB labs listening on http://127.0.0.1:' + port);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close());
  }
}

module.exports = { createLabServer };
