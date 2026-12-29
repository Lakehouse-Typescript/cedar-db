import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { PostgresProtocolClient } from 'postgres-protocol';
import { CedarDB, startServer } from '../dist/index.js';

async function fixture(t, options = {}) {
  const db = await CedarDB.open();
  const server = await startServer(db, { port: 0, ...options });
  const config = {
    host: '127.0.0.1',
    port: server.port,
    user: 'cedar',
    database: 'cedar',
    ssl: false,
    connectionTimeoutMillis: 15000,
  };
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.end()));
    await server.close();
    await db.close();
  });
  async function connect(overrides = {}) {
    const client = new pg.Client({ ...config, ...overrides });
    clients.push(client);
    await client.connect();
    return client;
  }
  return { db, server, config, connect };
}

test('pg returns row counts, ordered PostgreSQL fields and bound values', async (t) => {
  const { connect } = await fixture(t);
  const client = await connect();
  const [created, inserted] = await client.query(`
    CREATE TABLE sales (id integer PRIMARY KEY, city text, paid boolean, details jsonb);
    INSERT INTO sales VALUES (1, 'Oslo', false, NULL)
  `);
  assert.equal(created.command, 'CREATE');
  assert.equal(inserted.rowCount, 1);
  const add = {
    name: 'add-sale',
    text: 'INSERT INTO sales (id, city, paid, details) VALUES ($1, $2, $3, $4) RETURNING id, city, paid, details',
  };
  for (const id of [2, 3]) {
    const details = { id, tags: ['tea', 'coffee'] };
    const values = [id, "L'été ☕", true, details];
    const response = await client.query({ ...add, values });
    assert.equal(response.command, 'INSERT');
    assert.equal(response.rowCount, 1);
    assert.deepEqual(
      response.fields.map((f) => f.dataTypeID),
      [23, 25, 16, 3802],
    );
    assert.deepEqual(response.rows, [{ id, city: values[1], paid: true, details }]);
  }
  const found = await client.query('SELECT id, city, paid, details FROM sales WHERE id = $1', [1]);
  assert.deepEqual(found.rows, [{ id: 1, city: 'Oslo', paid: false, details: null }]);
  const empty = await client.query('SELECT id, city FROM sales WHERE id = $1', [99]);
  assert.equal(empty.rowCount, 0);
  assert.deepEqual(
    empty.fields.map((f) => f.name),
    ['id', 'city'],
  );
  const dup = await client.query({
    text: 'SELECT id, id FROM sales WHERE id = $1',
    rowMode: 'array',
    values: [1],
  });
  assert.deepEqual(dup.rows, [[1, 1]]);
});

test('pg sessions share commits, isolate uncommitted rows and recover from SQLSTATE errors', async (t) => {
  const { connect } = await fixture(t);
  const writer = await connect();
  const reader = await connect();
  await writer.query('CREATE TABLE notes (id integer PRIMARY KEY, note text)');
  await writer.query('BEGIN');
  await writer.query('INSERT INTO notes VALUES ($1, $2)', [1, 'visible after commit']);
  assert.deepEqual((await reader.query('SELECT * FROM notes')).rows, []);
  await writer.query('COMMIT');
  assert.equal((await reader.query('SELECT * FROM notes')).rowCount, 1);
  await writer.query('BEGIN');
  await assert.rejects(writer.query('INSERT INTO notes VALUES ($1, $2)', [1, null]), { code: '23505' });
  await assert.rejects(writer.query('SELECT * FROM notes'), { code: '25P02' });
  await writer.query('ROLLBACK');
  assert.equal((await writer.query('SELECT * FROM notes')).rowCount, 1);
  await writer.query('BEGIN');
  await writer.query('DELETE FROM notes');
  await writer.end();
  assert.equal((await reader.query('SELECT * FROM notes')).rowCount, 1);
});

test('text parameters preserve array quoting, timestamps and 64-bit integers', async (t) => {
  const { connect } = await fixture(t);
  const client = await connect();
  const labels = ['a,b', '"quoted"', 'back\\slash', '', 'NULL', null];
  const timestamp = new Date('2025-02-03T14:15:16.123Z');
  const id = '9007199254740993';
  const result = await client.query(
    'SELECT $1::text[] AS labels, $2::timestamptz AS happened, $3::bigint AS id',
    [labels, timestamp, id],
  );
  assert.deepEqual(result.rows, [{ labels, happened: timestamp, id }]);
  const distance = await client.query('SELECT $1::vector <-> $2::vector AS d', ['[3,4]', '[0,0]']);
  assert.deepEqual(distance.rows, [{ d: 5 }]);
  await assert.rejects(client.query('SELECT $1::text', ['a\0b']), { code: '22021' });
});

test('pg infers typed parameters for predicates on unindexed columns', async (t) => {
  const { connect } = await fixture(t);
  const client = await connect();
  const at = new Date('2025-02-03T14:15:16.123Z');
  await client.query('CREATE TABLE facts(id integer, flag boolean, details jsonb, ts timestamptz)');
  await client.query('INSERT INTO facts VALUES (1, true, $1, $2), (2, false, NULL, NULL)', [{ n: 42 }, at]);
  const find = async (predicate, value) =>
    (await client.query('SELECT id FROM facts WHERE ' + predicate, [value])).rows;
  assert.deepEqual(await find('flag = $1', true), [{ id: 1 }]);
  assert.deepEqual(await find('flag = $1', false), [{ id: 2 }]);
  assert.deepEqual(await find('ts = $1', at), [{ id: 1 }]);
  assert.deepEqual(await find('details @> $1', { n: 42 }), [{ id: 1 }]);
  await assert.rejects(find('id = $1', 'oops'), { code: '22P02' });
  const scalar = await client.query('SELECT $1::jsonb AS value', ['"hello"']);
  assert.deepEqual(scalar.rows, [{ value: 'hello' }]);
});

test('preparing a write has no side effects and a prepared statement can be reused', async (t) => {
  const { config, connect } = await fixture(t);
  const reader = await connect();
  await reader.query('CREATE TABLE orders (id integer PRIMARY KEY)');
  const client = await PostgresProtocolClient.connect(config);
  try {
    assert.equal(client.parameters.get('TimeZone'), 'UTC');
    const [version] = await client.query("SELECT current_setting('server_version')");
    assert.equal(client.parameters.get('server_version'), version.rows[0][0]);
    const statement = await client.prepare('INSERT INTO orders VALUES ($1)', { parameterTypes: [23] });
    assert.equal((await reader.query('SELECT * FROM orders')).rowCount, 0);
    await statement.execute([1]);
    await statement.execute([2]);
    await client.query('BEGIN');
    assert.equal(client.readyStatus, 'T');
    await assert.rejects(statement.execute([2]), { code: '23505' });
    assert.equal(client.readyStatus, 'E');
    await client.query('ROLLBACK');
    assert.equal(client.readyStatus, 'I');
    await statement.close();
    assert.deepEqual((await reader.query('SELECT * FROM orders ORDER BY id')).rows, [{ id: 1 }, { id: 2 }]);
  } finally {
    await client.close();
  }
});

test('parameter and result formats preserve binary integers and nulls', async (t) => {
  const { connect } = await fixture(t);
  const client = await connect();
  const id = Buffer.alloc(4);
  id.writeInt32BE(42);
  const response = await client.query({
    text: 'SELECT $1::integer AS id, $2::text AS note',
    values: [id, null],
    binary: true,
  });
  assert.deepEqual(response.rows, [{ id: 42, note: null }]);
  await client.query('BEGIN');
  await assert.rejects(client.query('SELECT $1::integer AS id', [Buffer.alloc(1)]), { code: '22P03' });
  await assert.rejects(client.query('SELECT 1'), { code: '25P02' });
  await client.query('ROLLBACK');
});

test('optional SCRAM checks the configured username and password', async (t) => {
  const { connect } = await fixture(t, { user: 'reporter', password: 'local-example' });
  await assert.rejects(connect({ user: 'reporter', password: 'incorrect' }), { code: '28P01' });
  await assert.rejects(connect({ user: 'other', password: 'local-example' }), { code: '28P01' });
  const reader = await connect({ user: 'reporter', password: 'local-example' });
  assert.deepEqual((await reader.query('SELECT 42 AS answer')).rows, [{ answer: 42 }]);
});

test('CSV COPY streams across UTF-8, CRLF and quote boundaries while preserving nulls', async (t) => {
  const { db, config } = await fixture(t);
  const client = await PostgresProtocolClient.connect(config);
  try {
    await db.exec('CREATE TABLE "My Sales" (id integer PRIMARY KEY, "Name" text, qty integer DEFAULT 8)');
    const input = Buffer.from('Name,id\r\n"a,""b",1\r\n"two\r\nlines ☕",2\r\n,3\r\n"",4');
    const loaded = await client.copyFrom(
      '/* batch */ COPY public."My Sales" ("Name", id) FROM STDIN WITH (FORMAT CSV, HEADER true);',
      Array.from(input, (byte) => Buffer.from([byte])),
    );
    assert.equal(loaded.commandTag, 'COPY 4');
    assert.deepEqual(loaded.response.columnFormats, [0, 0]);
    assert.deepEqual(await db.all('SELECT * FROM "My Sales" ORDER BY id'), [
      { id: 1, Name: 'a,"b', qty: 8 },
      { id: 2, Name: 'two\r\nlines ☕', qty: 8 },
      { id: 3, Name: null, qty: 8 },
      { id: 4, Name: '', qty: 8 },
    ]);
    const chunks = [];
    const exported = await client.copyTo('COPY "My Sales" (id,"Name") TO STDOUT WITH CSV HEADER', (b) =>
      chunks.push(b),
    );
    assert.equal(exported.rowCount, 4);
    assert.equal(Buffer.concat(chunks).toString(), 'id,Name\n1,"a,""b"\n2,"two\r\nlines ☕"\n3,\n4,""\n');
  } finally {
    await client.close();
  }
});

test('text COPY escapes round-trip and failed batches roll back atomically', async (t) => {
  const { db, config } = await fixture(t);
  const client = await PostgresProtocolClient.connect(config);
  try {
    await db.exec('CREATE TABLE logs (id integer PRIMARY KEY, line text)');
    const sql = 'COPY logs FROM STDIN';
    const input = '1\tline\\nwith\\ttab\n2\t\\N\n3\t\\\\N\n4\t\n';
    await client.copyFrom(sql, [Buffer.from(input)]);
    const chunks = [];
    await client.copyTo('COPY logs TO STDOUT', (b) => chunks.push(b));
    assert.equal(Buffer.concat(chunks).toString(), input);
    assert.deepEqual(
      (await db.all('SELECT line FROM logs ORDER BY id')).map((r) => r.line),
      ['line\nwith\ttab', null, '\\N', ''],
    );
    const batch = Buffer.from(Array.from({ length: 600 }, (_, i) => i + 5 + '\tvalue\n').join(''));
    await assert.rejects(client.copyFrom(sql, [batch, Buffer.from('1\tduplicate')]), { code: '23505' });
    function* interrupted() {
      yield batch;
      throw new Error('Input stream interrupted');
    }
    await assert.rejects(client.copyFrom(sql, interrupted()), /Input stream interrupted/);
    assert.equal(client.readyStatus, 'I');
    assert.deepEqual(await db.get('SELECT count(*) AS n FROM logs'), { n: 4 });
    await assert.rejects(client.copyFrom('COPY logs(missing) FROM STDIN', []), { code: '42703' });
    await assert.rejects(client.copyFrom(sql + '; DELETE FROM logs', []), { code: '0A000' });
    await client.query('BEGIN');
    await client.copyFrom(sql, [batch]);
    assert.equal(client.readyStatus, 'T');
    assert.deepEqual(await db.get('SELECT count(*) AS n FROM logs'), { n: 4 });
    await assert.rejects(client.copyFrom(sql + ' CSV', [Buffer.from('700,"broken')]), { code: '22P04' });
    assert.equal(client.readyStatus, 'E');
    await client.query('ROLLBACK');
    assert.deepEqual(await db.get('SELECT count(*) AS n FROM logs'), { n: 4 });
  } finally {
    await client.close();
  }
});

test('PostgreSQL timestamp parameters, results and COPY preserve all six fractional digits', async (t) => {
  const { config, connect } = await fixture(t);
  const client = await PostgresProtocolClient.connect(config);
  t.after(() => client.close());
  await client.query('CREATE TABLE ticks(ts timestamp, at_time timestamptz)');
  const negative = Buffer.alloc(8, 255);
  const positive = Buffer.alloc(8);
  positive.writeBigInt64BE(123n);
  await client.query('INSERT INTO ticks VALUES ($1, $2)', [
    { typeOid: 1114, format: 1, value: negative },
    { typeOid: 1184, format: 1, value: positive },
  ]);
  await client.copyFrom('COPY ticks FROM STDIN WITH CSV', [
    Buffer.from('2025-02-03 10:00:00.123'),
    Buffer.from('456,2025-02-03 12:00:00.123456+02\n'),
  ]);
  const [selected] = await client.query('SELECT * FROM ticks ORDER BY ts');
  assert.deepEqual(selected.rows, [
    ['1999-12-31 23:59:59.999999', '2000-01-01 00:00:00.000123+00'],
    ['2025-02-03 10:00:00.123456', '2025-02-03 10:00:00.123456+00'],
  ]);
  const chunks = [];
  await client.copyTo('COPY ticks TO STDOUT', (b) => chunks.push(b));
  assert.equal(Buffer.concat(chunks).toString(), selected.rows.map((r) => r.join('\t') + '\n').join(''));
  const pgClient = await connect();
  // Read the wire payload directly, since JavaScript Date only preserves milliseconds.
  const result = await pgClient.query({
    text: 'SELECT $1::timestamp AS ts, $2::timestamptz AS tz',
    values: ['2000-01-01 00:00:00.000123', positive],
    types: { getTypeParser: () => (v) => v },
    binary: true,
  });
  assert.deepEqual(result.rows, [{ ts: positive, tz: positive }]);
  await assert.rejects(
    client.query('SELECT $1::timestamp', [{ typeOid: 1114, format: 1, value: Buffer.alloc(7) }]),
    { code: '22P03' },
  );
});
