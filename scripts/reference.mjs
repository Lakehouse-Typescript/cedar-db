import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { CedarDB } from '../dist/index.js';

const bin = process.env.PG_BINDIR ?? execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
const run = (command, ...args) => execFileSync(join(bin, command), args, { encoding: 'utf8' });
const root = mkdtempSync(join(tmpdir(), 'cedar-pg-'));
const data = join(root, 'cluster');
const clients = [];
let checked = 0;

function launch() {
  run(
    'initdb',
    '-D',
    data,
    '-U',
    'reference',
    '--no-sync',
    '--no-locale',
    '-E',
    'UTF8',
    '--auth-local=trust',
    '--auth-host=reject',
  );
  // Only the private directory contains a socket. The developer's PostgreSQL
  // server and any PGHOST/PGPORT defaults stay outside the comparison.
  appendFileSync(
    join(data, 'postgresql.conf'),
    `
listen_addresses = ''
unix_socket_directories = '${root.replaceAll("'", "''")}'
unix_socket_permissions = 0700
port = 5432
timezone = 'UTC'
statement_timeout = '5s'
`,
  );
  run('pg_ctl', '-D', data, '-l', join(root, 'postgres.log'), '-w', 'start');
}

function normalize(rows, fields) {
  return rows.map((row) =>
    row.map((value, i) => {
      if (value == null) return value;
      // The pg text codec returns strings for int8 and numeric. Keep the full
      // integer width. Numeric outputs here are averages and date parts.
      if (fields[i].dataTypeID === 20) return BigInt(value);
      if (fields[i].dataTypeID === 1700) return Number(value);
      return value;
    }),
  );
}

async function session(db) {
  const client = new pg.Client({
    host: root,
    port: 5432,
    user: 'reference',
    database: 'postgres',
    ssl: false,
    connectionTimeoutMillis: 5000,
  });
  clients.push(client);
  await client.connect();
  const conn = db.connect();
  return async (text, values = [], code) => {
    if (code) {
      await assert.rejects(client.query(text, values), { code }, text);
      await assert.rejects(conn.query(text, values), { code }, text);
    } else {
      const expected = await client.query({ text, values, rowMode: 'array' });
      const actual = await conn.query(text, values);
      assert.deepEqual(
        actual.columns.map((c) => c.name),
        expected.fields.map((f) => f.name),
        text,
      );
      assert.deepEqual(
        normalize(actual.values, expected.fields),
        normalize(expected.rows, expected.fields),
        text,
      );
      if (expected.rowCount !== null) assert.equal(actual.rowCount, expected.rowCount, text);
    }
    ++checked;
  };
}

async function compare(db) {
  const write = await session(db);
  const read = await session(db);
  await read(
    `SELECT extract(second FROM $1::timestamptz) AS seconds,
      extract(epoch FROM $2::timestamp) AS before_epoch,
      extract(second FROM $3::timestamp(3)) AS rounded,
      date_part('microseconds', $1::timestamptz + interval '1 microsecond') AS tick`,
    ['2025-02-03 12:00:00.123456+02', '1969-12-31 23:59:59.999999', '1999-12-31 23:59:59.9995'],
  );
  await write('CREATE TABLE desks (id integer PRIMARY KEY, name text UNIQUE NOT NULL)');
  await write(`CREATE TABLE trades (
    id integer PRIMARY KEY, desk integer NOT NULL REFERENCES desks(id),
    lots integer CHECK (lots > 0), price integer NOT NULL, memo text
  )`);
  await write('CREATE INDEX trades_by_desk ON trades (desk, id)');
  await write("INSERT INTO desks VALUES (1,'Oslo'), (2,'Paris'), (3,'Tokyo')");
  await write(`INSERT INTO trades VALUES
    (1,1,3,12,'first'), (2,1,5,10,null), (3,2,4,15,'third'), (4,2,1,21,null)`);
  await write(
    'SELECT id, lots, memo FROM trades WHERE desk = $1 AND id BETWEEN $2 AND $3 ORDER BY id',
    [1, 2, 4],
  );
  await write('SELECT $1::bigint AS trade_key, $2::text AS note', ['9007199254740993', "A buyer's note"]);
  const report = `SELECT d.name, count(t.id) AS trades, coalesce(sum(t.price * t.lots),0) AS turnover
    FROM desks d LEFT JOIN trades t ON t.desk = d.id GROUP BY d.name ORDER BY d.name`;

  await read('BEGIN ISOLATION LEVEL REPEATABLE READ');
  await read(report);
  await write('BEGIN');
  await write('UPDATE trades SET lots = lots + $1 WHERE id = $2 RETURNING id, lots', [2, 1]);
  await write('SAVEPOINT before_duplicate');
  await write('INSERT INTO trades VALUES (1,1,2,10,null)', [], '23505');
  await write('SELECT 1', [], '25P02');
  await write('ROLLBACK TO SAVEPOINT before_duplicate');
  await write('RELEASE SAVEPOINT before_duplicate');
  await write('INSERT INTO trades VALUES (5,1,2,25,null) RETURNING desk, lots * price AS amount');
  await write(report);
  await write('COMMIT');
  await read(report);
  await read('COMMIT');
  await read(report);

  await write('BEGIN');
  await write('DELETE FROM trades WHERE id = 1 RETURNING id, price');
  await write('ROLLBACK');
  await write('DELETE FROM desks WHERE id = 1', [], '23503');
  await write('UPDATE trades SET lots = 0 WHERE id = 2', [], '23514');
  await write(`INSERT INTO trades VALUES (3,2,7,11,'revised')
    ON CONFLICT (id) DO UPDATE SET lots = excluded.lots, price = excluded.price RETURNING id, lots, price`);
  await read(`WITH totals AS (SELECT desk, sum(lots * price) AS turnover FROM trades GROUP BY desk)
    SELECT name, turnover FROM totals JOIN desks ON desks.id = totals.desk ORDER BY turnover DESC, name`);
  await read(`SELECT desk, count(DISTINCT lots) AS sizes, avg(price) AS mean_price,
    count(*) FILTER (WHERE memo IS NULL) AS anonymous FROM trades
    GROUP BY desk HAVING sum(lots) > 1 ORDER BY desk`);
  await read(`SELECT id, desk, row_number() OVER (PARTITION BY desk ORDER BY price, id) AS pos,
    sum(lots) OVER (PARTITION BY desk ORDER BY id) AS running_lots FROM trades ORDER BY id`);
  await read(`SELECT id, memo, lots FROM trades ORDER BY memo ASC NULLS LAST, id LIMIT 3 OFFSET 1`);
  await read(`SELECT count(*) AS n, sum(lots) AS total, avg(price) AS mean_price FROM trades WHERE id < 0`);
  await read(`SELECT i % 4 AS bucket, count(*) AS n, sum(i) AS total
    FROM generate_series(1, 1000) i GROUP BY i % 4 ORDER BY bucket`);
}

let db;
try {
  launch();
  db = await CedarDB.open();
  await compare(db);
  console.log(`${checked} statements matched ${run('postgres', '--version').trim()}`);
} finally {
  try {
    await Promise.all(clients.map((client) => client.end()));
    await db?.close();
  } finally {
    if (existsSync(join(data, 'postmaster.pid'))) run('pg_ctl', '-D', data, '-w', '-m', 'fast', 'stop');
    rmSync(root, { recursive: true, force: true });
  }
}
