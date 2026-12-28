import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const npm = process.env.npm_execpath;
assert.ok(npm, 'Run with npm run test:package');
const cwd = await mkdtemp(join(tmpdir(), 'cedar-consumer-'));
const node = (args, dir = cwd) => execFileSync(process.execPath, args, { cwd: dir, encoding: 'utf8' });
try {
  const [pkg] = JSON.parse(
    node([npm, 'pack', '--json', '--ignore-scripts', '--pack-destination', cwd], root),
  );
  const paths = new Set(pkg.files.map((f) => f.path));
  for (const path of [
    'README.md',
    'LICENSE',
    'examples/market.mjs',
    'dist/index.js',
    'dist/index.d.ts',
    'dist/server.js',
    'dist/cli.js',
  ]) {
    assert.ok(paths.has(path), 'Missing ' + path);
  }
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ type: 'module', private: true }));
  node([
    npm,
    'install',
    '--ignore-scripts',
    '--no-fund',
    '--no-audit',
    '--prefer-offline',
    './' + pkg.filename,
  ]);
  const installed = join(cwd, 'node_modules', pkg.name);
  await copyFile(join(installed, 'examples', 'market.mjs'), join(cwd, 'market.mjs'));
  const report = JSON.parse(node(['market.mjs']));
  assert.deepEqual(report.before, report.during);
  assert.deepEqual(report.after, [
    { symbol: 'ASH', turnover_cents: 620 },
    { symbol: 'PINE', turnover_cents: 2100 },
  ]);

  const source = [
    "import { open, type QueryResult } from 'cedar-db';",
    "import { startServer } from 'cedar-db/server';",
    'async function main() {',
    '  const db = await open();',
    '  const report: QueryResult<{n: number}> = await db.query("select $1::int as n", [42]);',
    '  const server = await startServer(db, { port: 0 });',
    '  console.log(report.rows[0].n);',
    '  await server.close();',
    '  await db.close();',
    '}',
    'void main();',
  ].join('\n');
  for (const ext of ['ts', 'cts']) await writeFile(join(cwd, 'example.' + ext), source);
  const compiler = join(root, 'node_modules', '.bin', 'tsc');
  execFileSync(
    compiler,
    [
      '--strict',
      '--module',
      'nodenext',
      '--target',
      'es2023',
      '--typeRoots',
      join(root, 'node_modules', '@types'),
      '--types',
      'node',
      'example.ts',
      'example.cts',
    ],
    { cwd, stdio: 'inherit' },
  );
  for (const ext of ['js', 'cjs']) assert.equal(node(['example.' + ext]).trim(), '42');
  for (const bin of ['cedar-db', 'cedar-ts']) {
    const cli = join(cwd, 'node_modules', '.bin', bin);
    const sql = 'SELECT 6 * 7 AS answer, version() AS engine';
    assert.deepEqual(JSON.parse(execFileSync(cli, ['--json', '-c', sql], { cwd, encoding: 'utf8' })), [
      { answer: 42, engine: pkg.name + ' ' + pkg.version },
    ]);
  }
  console.log(
    pkg.filename + ' passed strict TypeScript, ESM, CommonJS, server, CLI and market example checks.',
  );
} finally {
  await rm(cwd, { recursive: true, force: true });
}
