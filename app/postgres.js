'use strict';

const { createConnection } = require('node:net');

const maxSqlBytes = 16 * 1024;
const maxOutputBytes = 64 * 1024;
const maxFrameBytes = 1024 * 1024;
const host = '127.0.0.1';
const txStates = { I: 'idle', T: 'transaction', E: 'failed' };

class PgLabError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function message(type, payload) {
  const header = Buffer.alloc(5);
  header[0] = type.charCodeAt(0);
  header.writeUInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

function startup(readOnly, statementTimeout) {
  const params = Buffer.from([
    'user', 'learner',
    'database', 'practice',
    'client_encoding', 'UTF8',
    'application_name', 'db-labs',
    'options', [
      '-c search_path=public',
      '-c default_transaction_read_only=' + (readOnly ? 'on' : 'off'),
      '-c statement_timeout=' + statementTimeout,
      '-c idle_in_transaction_session_timeout=0',
      '-c TimeZone=UTC',
    ].join(' '),
    '', '',
  ].join('\0'));
  const header = Buffer.alloc(8);
  header.writeUInt32BE(header.length + params.length, 0);
  header.writeUInt32BE(196608, 4);
  return Buffer.concat([header, params]);
}

function cstring(payload, offset = 0) {
  const end = payload.indexOf(0, offset);
  if (end === -1) throw new Error('Missing PostgreSQL string terminator');
  return [payload.toString('utf8', offset, end), end + 1];
}

function diagnostics(payload) {
  const fields = Object.create(null);
  let offset = 0;
  while (payload[offset]) {
    const key = String.fromCharCode(payload[offset++]);
    [fields[key], offset] = cstring(payload, offset);
  }

  return [
    (fields.V ?? fields.S ?? 'ERROR') + ': ' + (fields.M ?? 'PostgreSQL error'),
    fields.C && 'SQLSTATE: ' + fields.C,
    fields.D && 'DETAIL: ' + fields.D,
    fields.H && 'HINT: ' + fields.H,
    fields.P && 'POSITION: ' + fields.P,
  ].filter(Boolean).join('\n');
}

function columns(payload) {
  const count = payload.readUInt16BE(0);
  const fields = [];
  let offset = 2;
  for (let i = 0; i < count; i++) {
    const [name, next] = cstring(payload, offset);
    fields.push({ name, oid: payload.readUInt32BE(next + 6) });
    offset = next + 18;
  }
  return fields;
}

function row(payload) {
  const count = payload.readUInt16BE(0);
  const values = [];
  let offset = 2;
  for (let i = 0; i < count; i++) {
    const length = payload.readInt32BE(offset);
    offset += 4;
    if (length === -1) {
      values.push(null);
    } else {
      if (length < 0 || length > payload.length - offset) throw new Error('Invalid PostgreSQL field length');
      values.push(payload.toString('utf8', offset, offset + length));
      offset += length;
    }
  }
  return values;
}

function printable(value) {
  if (value === null) return 'NULL';
  return value.replace(/[\t\r\n]/g, ch => ({ '\t': '\\t', '\r': '\\r', '\n': '\\n' })[ch]);
}

class PostgresConnection {
  constructor({ port, timeout, readOnly, statementTimeout }) {
    this.timeout = timeout;
    this.port = port;
    this.buffer = Buffer.alloc(0);
    this.txState = 'idle';
    this.socket = createConnection({ host, port });
    this.socket.setNoDelay(true);
    this.socket.on('data', chunk => this.receive(chunk));
    this.socket.on('error', () => this.disconnect(new PgLabError(502, 'PostgreSQL connection failed.')));
    this.socket.on('close', () => this.disconnect(new PgLabError(502, 'PostgreSQL disconnected. Start the exercise again.')));
    this.ready = this.request(startup(readOnly, statementTimeout), true);
  }

  request(packet, connecting = false) {
    if (this.socket.destroyed) {
      return Promise.reject(new PgLabError(409, 'This SQL session is closed. Start the exercise again.'));
    }
    if (this.pending) {
      return Promise.reject(new PgLabError(409, 'This SQL session already has a running command.'));
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.disconnect(new PgLabError(504, 'PostgreSQL timed out. Start the exercise again.'));
      }, this.timeout);

      this.pending = {
        resolve, reject, timer, connecting,
        lines: [],
        bytes: 0,
        limit: false,
        commandCount: 0,
        resultCount: 0,
        fields: [],
        rowCount: 0,
        firstRow: [],
        failed: false,
      };
      this.socket.write(packet);
    });
  }

  query(sql) {
    return this.request(message('Q', Buffer.from(sql + '\0')));
  }

  disconnect(error) {
    const pending = this.pending;
    if (pending && !pending.connecting && this.cancelKey && !this.socket.destroyed) {
      // Cancel the current query before dropping the socket. PostgreSQL can
      // keep executing until its next write if a client simply disconnects.
      const packet = Buffer.alloc(16);
      packet.writeUInt32BE(packet.length, 0);
      packet.writeUInt32BE(80877102, 4);
      this.cancelKey.copy(packet, 8);
      const cancel = createConnection({ host, port: this.port });
      cancel.on('error', () => cancel.destroy());
      cancel.setTimeout(1000, () => cancel.destroy());
      cancel.once('connect', () => cancel.end(packet));
    }
    if (pending) {
      this.pending = undefined;
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.socket.destroy();
  }

  close() {
    this.disconnect(new PgLabError(409, 'This SQL session ended. Start or reset the exercise.'));
  }

  receive(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    try {
      let offset = 0;
      while (this.buffer.length - offset >= 5) {
        const type = String.fromCharCode(this.buffer[offset]);
        const length = this.buffer.readUInt32BE(offset + 1);
        if (length < 4) throw new Error('Invalid PostgreSQL message length');
        if (length > maxFrameBytes) {
          this.disconnect(new PgLabError(502, 'A PostgreSQL response exceeded 1 MiB. Start the exercise again.'));
          return;
        }
        const end = offset + length + 1;
        if (end > this.buffer.length) break;
        this.receiveMessage(type, this.buffer.subarray(offset + 5, end));
        if (this.socket.destroyed) return;
        offset = end;
      }
      this.buffer = this.buffer.subarray(offset);
    } catch {
      this.disconnect(new PgLabError(502, 'Could not read the PostgreSQL response. Start the exercise again.'));
    }
  }

  receiveMessage(type, payload) {
    const pending = this.pending;
    if (!pending) return;

    function print(line) {
      const bytes = Buffer.byteLength(line) + 1;
      if (pending.limit || pending.bytes + bytes > maxOutputBytes - 80) {
        pending.limit = true;
        return;
      }
      pending.lines.push(line);
      pending.bytes += bytes;
    }

    switch (type) {
      case 'R':
        if (payload.readUInt32BE(0) !== 0) {
          this.disconnect(new PgLabError(502, 'PostgreSQL must allow learner TCP connections with trust authentication.'));
        }
        break;
      case 'K':
        if (payload.length !== 8) throw new Error('Invalid PostgreSQL cancellation key');
        this.cancelKey = Buffer.from(payload);
        break;
      case 'Z': {
        const state = txStates[String.fromCharCode(payload[0])];
        if (!state) throw new Error('Unknown PostgreSQL transaction status');
        this.txState = state;
        this.pending = undefined;
        clearTimeout(pending.timer);
        const lines = pending.lines;
        if (pending.limit) lines.push('[Output limited to 64 KiB]');
        pending.resolve({
          output: lines.join('\n') || 'OK',
          txState: state,
          failed: pending.failed,
          commandCount: pending.commandCount,
          resultCount: pending.resultCount,
          fields: pending.fields,
          rowCount: pending.rowCount,
          firstRow: pending.firstRow,
        });
        break;
      }
      case 'T':
        pending.fields = columns(payload);
        pending.resultCount++;
        print(pending.fields.map(field => printable(field.name)).join('\t'));
        break;
      case 'D': {
        pending.rowCount++;
        if (!pending.limit || pending.rowCount === 1) {
          const values = row(payload);
          if (pending.rowCount === 1) pending.firstRow = values;
          print(values.map(printable).join('\t'));
        }
        break;
      }
      case 'C':
        pending.commandCount++;
        print(cstring(payload)[0]);
        break;
      case 'I':
        print('Empty query');
        break;
      case 'E': {
        const error = diagnostics(payload);
        if (pending.connecting) {
          this.disconnect(new PgLabError(502, error));
        } else {
          pending.failed = true;
          print(error);
        }
        break;
      }
      case 'N':
        print(diagnostics(payload));
        break;
      case 'G':
        // COPY FROM STDIN waits for client-side data. End COPY cleanly so
        // the next simple query can use this session.
        this.socket.write(message('f', Buffer.from('The SQL terminal does not accept COPY FROM STDIN data.\0')));
        break;
      case 'd':
        print(payload.toString('utf8').replace(/\n$/, ''));
        break;
      case 'W':
        this.disconnect(new PgLabError(422, 'Bidirectional COPY is unavailable in this terminal.'));
        break;
    }
  }
}

function assertSql(code, field, { allowEmpty = false, status = 400 } = {}) {
  if (typeof code !== 'string' || (!allowEmpty && !code.trim()) || code.includes('\0')) {
    throw new PgLabError(status, 'Enter a valid ' + field + ' SQL statement.');
  }
  if (Buffer.byteLength(code) > maxSqlBytes) {
    throw new PgLabError(413, field + ' SQL exceeds 16 KiB.');
  }
}

function createPostgres({ port = 5432, timeout = 30_000 } = {}) {
  const connections = new Set();
  let active;
  let starting = false;
  let checking = false;
  let closed = false;
  let verification;

  function connect(readOnly = false) {
    const connection = new PostgresConnection({
      port, timeout, readOnly, statementTimeout: Math.max(1, timeout - 2000),
    });
    connections.add(connection);
    connection.socket.once('close', () => connections.delete(connection));
    return connection;
  }

  function requireResult(result, stage) {
    if (result.failed) throw new PgLabError(502, stage + ' failed:\n' + result.output);
  }

  async function start(body) {
    assertSql(body.seed, 'Seed', { allowEmpty: true, status: 500 });
    if (starting) throw new PgLabError(409, 'A PostgreSQL reset is in progress.');
    starting = true;
    active = undefined;
    for (const connection of connections) connection.close();

    let setup;
    let sessionA;
    let sessionB;
    try {
      setup = connect();
      await setup.ready;
      const oldSessions = 'FROM pg_stat_activity WHERE datname = current_database() ' +
        'AND usename = current_user AND pid <> pg_backend_pid()';
      const terminate = await setup.query('SELECT pg_terminate_backend(pid, 5000) ' + oldSessions);
      requireResult(terminate, 'Closing old sessions');
      const remaining = await setup.query('SELECT count(*) = 0 ' + oldSessions);
      requireResult(remaining, 'Verifying old sessions closed');
      if (remaining.firstRow[0] !== 't') throw new PgLabError(502, 'Could not stop the previous PostgreSQL sessions.');

      const reset = await setup.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public AUTHORIZATION learner;');
      requireResult(reset, 'Resetting public');
      if (body.seed.trim()) {
        const seed = await setup.query(body.seed);
        requireResult(seed, 'Seeding public');
        if (seed.txState !== 'idle') throw new PgLabError(500, 'The exercise seed left an open transaction.');
      }

      if (closed) throw new PgLabError(409, 'The PostgreSQL lab has closed.');
      sessionA = connect();
      sessionB = connect();
      await Promise.all([sessionA.ready, sessionB.ready]);
      if (closed) throw new PgLabError(409, 'The PostgreSQL lab has closed.');
      active = { key: body.key, A: sessionA, B: sessionB };
      return { output: 'Exercise ready. SQL sessions A and B are connected.' };
    } catch (error) {
      sessionA?.close();
      sessionB?.close();
      throw error;
    } finally {
      setup?.close();
      starting = false;
    }
  }

  async function check(body, exercise) {
    assertSql(body.checkSql, 'Check', { status: 500 });
    if (checking) throw new PgLabError(409, 'A PostgreSQL check is already running.');
    checking = true;
    try {
      verification = connect(true);
      await verification.ready;
      if (active !== exercise) throw new PgLabError(409, 'This exercise was reset.');
      const result = await verification.query(body.checkSql);
      if (result.failed) return { output: result.output, passed: false };
      const value = result.firstRow[0];
      if (result.commandCount !== 1 || result.resultCount !== 1 || result.fields.length !== 1 ||
          result.fields[0].oid !== 16 || result.rowCount !== 1 || !['t', 'f'].includes(value)) {
        throw new PgLabError(500, 'The exercise check must return one boolean value.');
      }
      const passed = value === 't';
      return { output: passed ? 'Check passed.' : 'Check failed. Verify the required database state.', passed };
    } finally {
      verification?.close();
      verification = undefined;
      checking = false;
    }
  }

  return {
    async handle(route, body) {
      if (closed) throw new PgLabError(409, 'The PostgreSQL lab has closed.');
      if (typeof body?.key !== 'string' || !/^(?:sql|internals|incidents)-[1-9]\d*$/.test(body.key)) {
        throw new PgLabError(400, 'Choose a valid PostgreSQL exercise.');
      }
      if (route === '/api/pg/start') return start(body);
      if (route !== '/api/pg/run' && route !== '/api/pg/check') {
        throw new PgLabError(404, 'Route not found.');
      }
      const exercise = active;
      if (starting || body.key !== exercise?.key) {
        throw new PgLabError(409, 'This PostgreSQL exercise is inactive. Start it again.');
      }
      if (route === '/api/pg/check') return check(body, exercise);
      if (body.session !== 'A' && body.session !== 'B') {
        throw new PgLabError(400, 'Choose SQL session A or B.');
      }
      assertSql(body.code, 'Run');
      const result = await exercise[body.session].query(body.code);
      if (active !== exercise) throw new PgLabError(409, 'This exercise was reset.');
      return { output: result.output, txState: result.txState };
    },
    close() {
      closed = true;
      active = undefined;
      for (const connection of connections) connection.close();
    },
  };
}

module.exports = { createPostgres };
