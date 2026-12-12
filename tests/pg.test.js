'use strict';

const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { test } = require('node:test');
const { createPostgres } = require('../app/postgres');
const incidents = require('../curriculum/incidents.json');

const testPort = Number(process.env.PG_LAB_TEST_PORT);
const oldKey = 'sql-1';
const nextKey = 'incidents-2';
const seed = [
  'CREATE TABLE widgets (id integer PRIMARY KEY, value integer NOT NULL);',
  'INSERT INTO widgets VALUES (1, 10);',
].join('\n');

test('real PostgreSQL sessions keep transaction state and reset independently', {
  skip: !testPort && 'Set PG_LAB_TEST_PORT for a disposable learner/practice PostgreSQL instance',
}, async t => {
  const lab = createPostgres({ port: testPort });
  t.after(() => lab.close());
  const start = (key, sql = seed) => lab.handle('/api/pg/start', { key, seed: sql });
  const run = (session, code, key = oldKey) => lab.handle('/api/pg/run', { key, session, code });
  const check = (checkSql, key = oldKey) => lab.handle('/api/pg/check', { key, checkSql });
  const hasStatus = status => error => error.status === status;

  await assert.rejects(run('A', 'SELECT 1'), hasStatus(409));
  await start(oldKey);

  await t.test('uses learner and retains private session state', async () => {
    const a = await run('A', 'SELECT pg_backend_pid() AS backend');
    const b = await run('B', 'SELECT pg_backend_pid() AS backend');
    assert.notEqual(a.output, b.output);

    assert.equal((await run('A', 'SELECT current_schema()')).output, 'current_schema\npublic\nSELECT 1');
    assert.equal((await check([
      'SELECT NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)',
      'FROM pg_roles WHERE rolname = current_user',
    ].join(' '))).passed, true);
    assert.equal((await run('A', 'CREATE TEMP TABLE only_a (id int)')).txState, 'idle');
    assert.equal((await check("SELECT to_regclass('pg_temp.only_a') IS NULL")).passed, true);
    assert.equal((await check('UPDATE widgets SET value = 99 RETURNING true')).passed, false);
    await assert.rejects(check('SELECT true; SELECT true'), hasStatus(500));
    await assert.rejects(check('SELECT 1'), hasStatus(500));
  });

  await t.test('supports MVCC reads and writes that block only their own session', async () => {
    assert.equal((await run('A', 'BEGIN; UPDATE widgets SET value = 20 WHERE id = 1')).txState, 'transaction');
    assert.equal((await run('A', 'SELECT value FROM widgets')).output, 'value\n20\nSELECT 1');
    assert.equal((await run('B', 'SELECT value FROM widgets')).output, 'value\n10\nSELECT 1');
    assert.equal((await check('SELECT value = 10 FROM widgets')).passed, true);

    const blocked = run('B', 'UPDATE widgets SET value = value + 1 WHERE id = 1 RETURNING value');
    const observed = Promise.race([blocked.then(() => 'completed'), sleep(100, 'waiting')]);
    await assert.rejects(run('B', 'SELECT 1'), hasStatus(409));
    assert.equal(await observed, 'waiting');
    assert.equal((await run('A', 'COMMIT')).txState, 'idle');
    assert.equal((await blocked).output, 'value\n21\nUPDATE 1');
    assert.equal((await check('SELECT value = 21 FROM widgets')).passed, true);
  });

  await t.test('reports SQL errors and retains failed-transaction state until rollback', async () => {
    await run('A', 'BEGIN');
    const division = await run('A', 'SELECT 1 / 0');
    assert.equal(division.txState, 'failed');
    assert.match(division.output, /division by zero/);
    assert.match((await run('A', 'SELECT 1')).output, /25P02/);
    assert.equal((await run('A', 'ROLLBACK')).txState, 'idle');
    assert.equal((await run('B', 'SELECT value FROM widgets')).output, 'value\n21\nSELECT 1');

    const large = await run('A', 'SELECT repeat(' + "'x'" + ', 100) FROM generate_series(1, 1000)');
    assert.match(large.output, /Output limited to 64 KiB/);
    assert(Buffer.byteLength(large.output) <= 64 * 1024);
    assert.equal((await run('A', 'SELECT 1 AS still_connected')).output, 'still_connected\n1\nSELECT 1');
  });

  await t.test('cancels old blocked sessions and resets only the practice schema', async () => {
    await run('A', 'BEGIN; UPDATE widgets SET value = 100');
    const blocked = run('B', 'UPDATE widgets SET value = 999');
    const ended = assert.rejects(blocked, hasStatus(409));
    await start(nextKey, seed.replace('(1, 10)', '(1, 42)'));
    await ended;

    await assert.rejects(run('A', 'SELECT 1'), hasStatus(409));
    assert.equal((await run('A', 'SELECT value FROM widgets', nextKey)).output, 'value\n42\nSELECT 1');
    assert.equal((await check('SELECT value = 42 FROM widgets', nextKey)).passed, true);
    assert.equal((await run('B', "SELECT to_regclass('pg_temp.only_a') IS NULL", nextKey)).txState, 'idle');
    await start(nextKey);
    assert.equal((await run('B', 'SELECT value FROM widgets', nextKey)).output, 'value\n10\nSELECT 1');
  });
});


test('live PostgreSQL incident checks fail before the worked solution and pass afterward', {
  skip: !testPort && 'Set PG_LAB_TEST_PORT for a disposable learner/practice PostgreSQL instance',
}, async t => {
  const lab = createPostgres({ port: testPort });
  t.after(() => lab.close());
  await lab.handle('/api/pg/start', { key: 'internals-1', seed: '' });

  for (const incident of incidents.filter(item => item.mode === 'pg')) {
    await t.test(incident.title, async () => {
      const key = 'incidents-' + incident.id;
      const check = () => lab.handle('/api/pg/check', { key, checkSql: incident.checkSql });
      await lab.handle('/api/pg/start', { key, seed: incident.seed });
      assert.equal((await check()).passed, false);
      for (const { session, code } of incident.commands) {
        const result = await lab.handle('/api/pg/run', { key, session, code });
        if (code.includes("SET lock_timeout = '2s'")) assert.match(result.output, /55P03/);
        else assert.doesNotMatch(result.output, /^ERROR:/m);
      }
      assert.equal((await check()).passed, true);
    });
  }
});
