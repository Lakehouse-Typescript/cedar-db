import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(args, input = '', expected = 0) {
  const result = spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, expected, result.error?.message ?? result.stderr);
  return expected ? result.stderr : result.stdout;
}

test('commands and files run in order and share a persistent database', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cedar-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, 'orders.cedar');
  const file = join(dir, 'setup.sql');
  await writeFile(file, "INSERT INTO orders VALUES (1, 'first; item')");
  const output = run([
    db,
    '--json',
    '-c',
    'CREATE TABLE orders(id integer PRIMARY KEY, item text)',
    '-f',
    file,
    '-c',
    'SELECT * FROM orders',
  ]);
  assert.deepEqual(JSON.parse(output), [{ id: 1, item: 'first; item' }]);
  assert.equal(run([db, '--json'], 'SELECT * FROM orders'), output);
});

test('stdin, JSON bigints, help and errors', () => {
  assert.equal(
    run([':memory:', '--json', '-f', '-'], "SELECT '9007199254740993'::bigint AS id; SELECT 2 AS n;"),
    '[{"id":"9007199254740993"}]\n[{"n":2}]\n',
  );
  assert.match(run([], 'SELECT 42 AS answer'), /answer/);
  assert.match(run(['--help']), /cedar-ts/);
  assert.match(run(['--port', '99999', '--serve'], '', 1), /port/);
  assert.match(run(['-c', 'SELECT * FROM missing'], '', 1), /42P01.*missing/);
});

test('--serve starts after setup SQL and shuts down on SIGTERM', { timeout: 45000 }, async (t) => {
  const child = spawn(
    process.execPath,
    [cli, '--serve', '--port', '0', '-c', 'CREATE TABLE events(id integer)'],
    {
      env: { ...process.env, CEDAR_PASSWORD: 'local-example' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });
  const [line] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(20000) });
  const match = /postgresql:\/\/127\.0\.0\.1:(\d+)\/cedar/.exec(String(line));
  assert.ok(match, String(line));
  const client = new pg.Client({
    host: '127.0.0.1',
    port: Number(match[1]),
    database: 'cedar',
    user: 'cedar',
    password: 'local-example',
    ssl: false,
    connectionTimeoutMillis: 15000,
  });
  try {
    await client.connect();
    assert.equal((await client.query('SELECT id FROM events')).rowCount, 0);
  } finally {
    await client.end();
  }
  const closed = once(child, 'exit');
  child.kill('SIGTERM');
  assert.deepEqual(await closed, [0, null]);
});
