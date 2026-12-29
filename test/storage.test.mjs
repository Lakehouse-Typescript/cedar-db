import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../dist/storage.js';

function definition(name = 'accounts') {
  return {
    name,
    columns: [
      { name: 'id', type: 'integer', nullable: false, serial: true },
      { name: 'label', type: 'text', nullable: true },
    ],
    indexes: [{ name: name + '_pkey', columns: ['id'], unique: true, primary: true }],
    checks: [],
    foreignKeys: [],
  };
}

function seed(store) {
  const tx = store.begin();
  tx.create(definition());
  tx.insert('accounts', [tx.nextSerial('accounts', 'id'), 'one']);
  tx.insert('accounts', [tx.nextSerial('accounts', 'id'), 'two']);
  tx.commit();
}

function rows(tx, table = 'accounts') {
  return [...tx.scan(table)].map((row) => row.values);
}

function pathFor(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cedar-storage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'data.cedar');
}

test('snapshots preserve rows and indexes while disjoint writes merge', () => {
  const db = new Store();
  seed(db);
  const reader = db.begin(true);
  const a = db.begin(),
    b = db.begin();
  a.update('accounts', 1, [10, 'first']);
  b.update('accounts', 2, [20, 'second']);
  b.insert('accounts', [30, 'third']);
  a.commit();
  assert.deepEqual(rows(b), [
    [1, 'one'],
    [20, 'second'],
    [30, 'third'],
  ]);
  b.commit();
  assert.deepEqual(rows(reader), [
    [1, 'one'],
    [2, 'two'],
  ]);
  assert.deepEqual(
    [...reader.lookup('accounts', ['id'], [1])].map((r) => r.values),
    [[1, 'one']],
  );
  assert.throws(() => reader.lock('accounts', 1), { code: '25006' });
  assert.throws(() => reader.insert('accounts', [40, 'fourth']), { code: '25006' });
  reader.commit();
  assert.throws(() => reader.scan('accounts'), { code: '25P01' });
  const current = db.begin();
  assert.deepEqual(rows(current), [
    [10, 'first'],
    [20, 'second'],
    [30, 'third'],
  ]);
  assert.deepEqual([...current.lookup('accounts', ['id'], [1])], []);
  db.close();
  assert.throws(() => current.table('accounts'), { code: '25P01' });
  assert.throws(() => db.begin(), { code: '08003' });
});

test('row locks, stale writes and rollback to a nested savepoint', () => {
  const db = new Store();
  seed(db);
  const a = db.begin(),
    b = db.begin();
  a.lock('accounts', 1);
  a.savepoint('s');
  a.delete('accounts', 2);
  a.savepoint('s');
  a.create(definition('scratch'));
  a.rollbackTo('s');
  assert.throws(() => a.table('scratch'), { code: '42P01' });
  assert.equal(b.lock('accounts', 2, true), false);
  a.release('s');
  a.rollbackTo('s');
  assert.deepEqual(rows(a), [
    [1, 'one'],
    [2, 'two'],
  ]);
  assert.equal(b.lock('accounts', 2, true), true);
  assert.equal(b.lock('accounts', 1, true), false);
  assert.throws(() => b.delete('accounts', 1), { code: '40001' });
  b.update('accounts', 2, [2, 'changed']);
  b.commit();
  assert.throws(() => a.lock('accounts', 2, true), { code: '40001' });
  a.rollback();
  const c = db.begin();
  assert.equal(c.lock('accounts', 1), true);
  assert.throws(() => c.rollbackTo('missing'), { code: '3B001' });
  db.close();
});

test('constraints are atomic across secondary indexes and null values stay distinct', () => {
  const db = new Store();
  const tx = db.begin();
  const def = definition();
  def.indexes.push({ name: 'uq', columns: ['label'], unique: true });
  tx.create(def);
  tx.insert('accounts', [1, null]);
  tx.insert('accounts', [2, null]);
  tx.insert('accounts', [3, 'pine']);
  assert.throws(() => tx.insert('accounts', [4, 'pine']), { code: '23505' });
  assert.throws(() => tx.update('accounts', 1, [2, 'oak']), { code: '23505' });
  assert.throws(() => tx.insert('accounts', [null, 'spruce']), { code: '23502' });
  assert.equal([...tx.lookup('accounts', ['label'], [null])].length, 2);
  assert.equal([...tx.lookup('accounts', ['id'], [4])].length, 0);
  assert.equal([...tx.lookup('accounts', ['label'], ['oak'])].length, 0);
  assert.deepEqual(rows(tx), [
    [1, null],
    [2, null],
    [3, 'pine'],
  ]);
  tx.commit();
  const a = db.begin(),
    b = db.begin();
  a.insert('accounts', [4, 'maple']);
  b.insert('accounts', [5, 'maple']);
  a.commit();
  assert.throws(() => b.commit(), { code: '23505' });
  assert.equal([...db.begin().scan('accounts')].length, 4);
  db.close();
});

test('ordered index edits agree with a reference scan, including compound prefixes', () => {
  const db = new Store();
  const tx = db.begin();
  const def = definition();
  tx.create(def);
  const expected = new Map();
  for (let i = 0; i < 5000; ++i) {
    const row = [(i * 3263) % 5000, String(i % 37)];
    expected.set(tx.insert('accounts', row), row);
  }
  assert.equal(tx.lookup('accounts', ['label'], ['2']), undefined);
  assert.throws(
    () => tx.alter({ ...def, indexes: [...def.indexes, { name: 'bad', columns: ['label'], unique: true }] }),
    { code: '23505' },
  );
  tx.alter({ ...def, indexes: [...def.indexes, { name: 'labels', columns: ['label', 'id'], unique: true }] });
  for (let id = 1; id <= 5000; ++id) {
    if (id % 4 === 0) {
      tx.delete('accounts', id);
      expected.delete(id);
    } else if (id % 3 === 0) {
      const row = [expected.get(id)[0], '2'];
      tx.update('accounts', id, row);
      expected.set(id, row);
    }
  }
  assert.deepEqual(rows(tx), [...expected.values()]);
  const matching = [...tx.lookup('accounts', ['label'], ['2'])].map((r) => r.values);
  assert.deepEqual(
    matching,
    [...expected.values()].filter((r) => r[1] === '2').sort((a, b) => a[0] - b[0]),
  );
  for (const [id, row] of expected) {
    assert.deepEqual([...tx.lookup('accounts', ['id', 'label'], row)], [{ id, values: row }]);
  }
  db.close();
});

test('foreign keys restrict parent edits and detect concurrent write skew', () => {
  const db = new Store();
  seed(db);
  const tx = db.begin();
  const child = definition('entries');
  child.columns.push({ name: 'owner', type: 'integer', nullable: true });
  child.foreignKeys.push({ columns: ['owner'], table: 'accounts', references: [] });
  tx.create(child);
  tx.insert('entries', [1, 'entry', 1]);
  tx.insert('entries', [2, 'empty', null]);
  assert.throws(() => tx.insert('entries', [3, 'orphan', 99]), { code: '23503' });
  assert.throws(() => tx.update('accounts', 1, [3, 'renumbered']), { code: '23503' });
  assert.throws(() => tx.delete('accounts', 1), { code: '23503' });
  assert.throws(() => tx.drop('accounts'), { code: '2BP01' });
  tx.commit();
  const a = db.begin(),
    b = db.begin();
  a.delete('accounts', 2);
  b.insert('entries', [3, 'new', 2]);
  a.commit();
  assert.throws(() => b.commit(), { code: '23503' });
  assert.equal(rows(db.begin(), 'entries').length, 2);
  db.close();
});

test('file checkpoints retain committed rows, sequence values and large integers', (t) => {
  const path = pathFor(t);
  const db = new Store(path);
  seed(db);
  assert.throws(() => new Store(path), { code: '55P03' });
  const tx = db.begin();
  const def = definition('payload');
  def.columns[0].type = 'bigint';
  def.columns[1].type = 'jsonb';
  tx.create(def);
  const input = { items: [3, 'four'] };
  tx.insert('payload', [9007199254740993n, input]);
  input.items.push('outside');
  tx.commit();
  db.begin().drop('accounts');
  db.close();
  const reopened = new Store(path);
  const check = reopened.begin();
  assert.deepEqual(rows(check, 'payload'), [[9007199254740993n, { items: [3, 'four'] }]]);
  assert.equal(check.nextSerial('accounts', 'id'), 3);
  assert.deepEqual(rows(check), [
    [1, 'one'],
    [2, 'two'],
  ]);
  reopened.close();
  const data = readFileSync(path);
  data[data.length - 1] ^= 1;
  writeFileSync(path, data);
  assert.throws(() => new Store(path), { code: 'XX001' });
  assert.equal(existsSync(path + '.lock'), false);
});

test('unclean shutdown replays committed edits and discards a partial final append', (t) => {
  const path = pathFor(t);
  const db = new Store(path);
  seed(db);
  db.close();
  const url = new URL('../dist/storage.js', import.meta.url);
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { Store } from ${JSON.stringify(url.href)};
    const db = new Store(process.argv[1]);
    const a = db.begin();
    a.update('accounts', 1, [1,'changed']);
    a.delete('accounts', 2);
    a.insert('accounts', [a.nextSerial('accounts','id'),'added']);
    a.commit();
    db.begin().insert('accounts', [4,'pending']);
    process.exit(0);
  `,
      path,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(child.status, 0, child.stderr);
  appendFileSync(path, Buffer.from([5, 0, 0, 0]));
  const recovered = new Store(path);
  const tx = recovered.begin();
  assert.deepEqual(rows(tx), [
    [1, 'changed'],
    [3, 'added'],
  ]);
  assert.equal(tx.nextSerial('accounts', 'id'), 4);
  tx.insert('accounts', [4, 'following']);
  tx.commit();
  recovered.close();
  const final = new Store(path);
  assert.deepEqual(rows(final.begin()), [
    [1, 'changed'],
    [3, 'added'],
    [4, 'following'],
  ]);
  final.close();
});

test('catalog changes keep their snapshot and reject incompatible foreign keys', () => {
  const db = new Store();
  seed(db);
  const tx = db.begin();
  const bad = definition('bad');
  bad.foreignKeys.push({ columns: ['label'], table: 'accounts', references: ['id'] });
  assert.throws(() => tx.create(bad), { code: '42804' });
  const reader = db.begin();
  const old = tx.table('accounts');
  tx.alter({ ...old, indexes: [...old.indexes, { name: 'labels', columns: ['label'], unique: true }] });
  tx.commit();
  assert.equal(reader.lookup('accounts', ['label'], ['one']), undefined);
  assert.throws(() => reader.update('accounts', 1, [1, 'renamed']), { code: '40001' });
  const locked = db.begin();
  locked.lock('accounts', 1);
  const drop = db.begin();
  drop.drop('accounts');
  assert.throws(() => drop.commit(), { code: '40001' });
  locked.rollback();
  db.close();
});

test('bounded index scans respect the equality prefix, endpoints and null ordering', () => {
  const db = new Store();
  const tx = db.begin();
  const table = definition();
  table.columns.push({ name: 'price', type: 'integer', nullable: true });
  table.indexes.push({ name: 'prices', columns: ['label', 'price'], unique: false });
  tx.create(table);
  let i = 0;
  for (const label of ['a', 'b', 'c']) {
    for (const price of [null, 1, 2, 2, 3, 4]) tx.insert('accounts', [++i, label, price]);
  }
  const prices = (bounds) =>
    [...tx.range('accounts', ['label'], ['b'], 'price', bounds)].map((r) => r.values[2]);
  const at = (value, inclusive = true) => ({ value, inclusive });
  assert.deepEqual(prices({ lower: at(2), upper: at(4, false) }), [2, 2, 3]);
  assert.deepEqual(prices({ lower: at(2, false) }), [3, 4]);
  assert.deepEqual(prices({ upper: at(2) }), [1, 2, 2]);
  assert.deepEqual(prices({ lower: at(4), upper: at(1) }), []);
  assert.deepEqual(prices({ lower: at(null) }), []);
  assert.equal(tx.range('accounts', [], [], 'price', { lower: at(3) }), undefined);
  db.close();
});

test('millisecond checkpoints rebuild timestamp indexes in microsecond order', (t) => {
  const path = pathFor(t);
  const db = new Store(path);
  const tx = db.begin();
  const def = definition('ticks');
  def.columns[0] = { name: 'id', type: 'timestamptz', nullable: false };
  def.columns[1].type = 'timestamp[]';
  tx.create(def);
  const legacy = '2025-02-03T10:00:00.123Z';
  const exact = '2025-02-03T10:00:00.123001Z';
  tx.insert('ticks', [legacy, [legacy, null]]);
  tx.insert('ticks', [exact, [exact]]);
  tx.commit();
  db.close();

  const reopened = new Store(path);
  const reader = reopened.begin();
  const aligned = '2025-02-03T10:00:00.123000Z';
  assert.deepEqual(
    [...reader.lookup('ticks', ['id'], [aligned])].map((r) => r.values),
    [[aligned, [aligned, null]]],
  );
  assert.deepEqual(
    [...reader.lookup('ticks', ['id'], [exact])].map((r) => r.values),
    [[exact, [exact]]],
  );
  reopened.close();
});
