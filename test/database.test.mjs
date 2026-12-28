import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, CedarError } from '../dist/index.js';

async function fixture(t) {
  const db = await open();
  t.after(() => db.close());
  return db;
}

test('embedded statements bind values, expose descriptions and preserve positional results', async (t) => {
  const db = await fixture(t);
  await db.exec('create table orders(id serial primary key, label text not null, qty int default 1)');
  const insert = await db.prepare('insert into orders(label) values ($1) returning id, label, qty');
  assert.deepEqual(insert.description.parameterTypes, ['text']);
  assert.deepEqual(
    insert.description.columns.map((c) => c.name),
    ['id', 'label', 'qty'],
  );
  assert.deepEqual(await db.all('select * from orders'), []);
  const label = "O'Brien; $2; ASOF JOIN";
  assert.deepEqual(await insert.get([label]), { id: 1, label, qty: 1 });
  assert.equal((await insert.query(['second'])).rowCount, 1);
  const r = await db.sql`select id, qty as id from orders where label = ${'second'}`;
  assert.deepEqual(r.values, [[2, 1]]);
  assert.deepEqual(r.rows, [{ id: 1 }]);
  assert.equal(await db.get('select * from orders where false'), undefined);
  await assert.rejects(insert.query([]), { code: '08P01' });
  await insert.close();
  await assert.rejects(insert.query(['third']), { code: '26000' });
  await assert.rejects(db.query('select $1; select 1', [1]), { code: '42601' });
  await assert.rejects(db.prepare('select 1; select 2'), { code: '42601' });
  await assert.rejects(
    db.query('select * from missing'),
    (e) => e instanceof CedarError && e.code === '42P01',
  );
});

test('upserts, defaults, generated identity, checks and references share statement atomicity', async (t) => {
  const db = await fixture(t);
  await db.exec(`
    create table stores(id int generated always as identity primary key, region text default 'north');
    create table stock(store int references stores(id), sku text, qty int default 0,
      primary key(store,sku), check(qty>=0));
    insert into stores default values;
    insert into stock(store,sku) values (1,'A'),(1,'B');
  `);
  await assert.rejects(db.exec('insert into stores(id) values (12)'), { code: '428C9' });
  await assert.rejects(db.exec("insert into stock values (2,'A',2)"), { code: '23503' });
  const sql = `insert into stock values ($1,$2,$3)
    on conflict (store,sku) do update set qty=stock.qty+excluded.qty
    where excluded.qty > 0 returning qty`;
  assert.deepEqual(await db.get(sql, [1, 'A', 5]), { qty: 5 });
  assert.deepEqual(await db.get(sql, [1, 'A', 4]), { qty: 9 });
  assert.equal((await db.query(sql, [1, 'A', 0])).rowCount, 0);
  assert.equal((await db.query("insert into stock values (1,'A',1) on conflict do nothing")).rowCount, 0);
  await assert.rejects(db.exec('update stock set qty=qty-1'), { code: '23514' });
  assert.deepEqual(await db.all('select qty from stock order by sku'), [{ qty: 9 }, { qty: 0 }]);
  await assert.rejects(db.exec('delete from stores where id=1'), { code: '23503' });
  await assert.rejects(db.exec("insert into stock values (1,'C',0),(1,'A',1)"), { code: '23505' });
  assert.deepEqual(await db.get('select count(*) as n from stock'), { n: 2 });
  assert.deepEqual(await db.get("delete from stock where sku='B' returning qty"), { qty: 0 });
});

test('scripts and explicit transactions restore writes, schema, savepoints and locks', async (t) => {
  const db = await fixture(t);
  await assert.rejects(db.exec('create table tmp(i int); insert into tmp values (1); select 1/0'), {
    code: '22012',
  });
  await assert.rejects(db.query('select * from tmp'), { code: '42P01' });
  await db.exec(
    'create table accounts(id int primary key, n int); insert into accounts values (1,10),(2,20)',
  );
  const other = db.connect();
  await db.exec('begin; savepoint a; update accounts set n=n+1 where id=1; savepoint b');
  await assert.rejects(other.query('update accounts set n=30 where id=1'), { code: '40001' });
  await assert.rejects(db.exec('insert into accounts values (2,50)'), { code: '23505' });
  assert.equal(db.transactionStatus, 'E');
  await assert.rejects(db.query('select 1'), { code: '25P02' });
  await db.exec('rollback to savepoint b');
  assert.deepEqual(await db.get('select n from accounts where id=1'), { n: 11 });
  await db.exec('rollback to a; release a');
  await other.exec('update accounts set n=31 where id=1');
  assert.deepEqual(await db.get('select sum(n) as n from accounts'), { n: 30 });
  await assert.rejects(db.exec('delete from accounts where id=1'), { code: '40001' });
  assert.equal((await db.query('commit')).command, 'ROLLBACK');
  assert.equal(db.transactionStatus, 'I');
  assert.deepEqual(await db.get('select sum(n) as n from accounts'), { n: 51 });
  await db.exec('begin; drop table accounts; rollback');
  assert.deepEqual(await db.get('select count(*) as n from accounts'), { n: 2 });
});

test('callback sessions isolate asynchronous writers and never commit caught SQL errors', async (t) => {
  const db = await fixture(t);
  await db.exec('create table jobs(id int primary key,n int); insert into jobs values(1,1),(2,2)');
  await db.transaction(async (tx) => {
    await tx.exec('update jobs set n=11 where id=1');
    await db.transaction(async (writer) => writer.exec('update jobs set n=22 where id=2'));
    assert.equal((await tx.get('select sum(n) as n from jobs')).n, 13);
    assert.equal((await db.get('select sum(n) as n from jobs')).n, 23);
  });
  assert.equal((await db.get('select sum(n) as n from jobs')).n, 33);
  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.exec('delete from jobs');
      throw new Error('cancel');
    }),
    /cancel/,
  );
  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.exec('delete from jobs where id=1');
      await assert.rejects(tx.exec('insert into jobs values(2,9)'), { code: '23505' });
    }),
    { code: '25P02' },
  );
  await assert.rejects(
    db.transaction((tx) => tx.exec('delete from jobs where false'), { readOnly: true }),
    { code: '25006' },
  );
  assert.equal((await db.get('select sum(n) as n from jobs')).n, 33);
});

test('bulk insertion validates each row, discards failed batches and detaches nested values', async (t) => {
  const db = await fixture(t);
  await db.exec('create table docs(id serial primary key, body jsonb, tags text[], qty int check(qty>0))');
  const body = { topic: 'sql', counts: [2, 4] };
  function* records() {
    yield [body, ['one', null], 1];
    yield [{ topic: 'db' }, [], 2];
  }
  assert.equal(await db.copyFrom('docs', ['body', 'tags', 'qty'], records()), 2);
  body.counts.push(9);
  const first = await db.get('select * from docs where id=1');
  assert.deepEqual(first.body.counts, [2, 4]);
  first.tags[0] = 'changed';
  first.body.counts.pop();
  const original = await db.get('select body,tags from docs where id=1');
  assert.deepEqual(original, { body: { topic: 'sql', counts: [2, 4] }, tags: ['one', null] });
  await assert.rejects(db.copyFrom('docs', ['qty'], [[4], [-2]]), { code: '23514' });
  await assert.rejects(db.copyFrom('docs', ['unknown'], []), { code: '42703' });
  await assert.rejects(db.copyFrom('docs', ['qty'], [[]]), { code: '22P04' });
  assert.equal((await db.get('select count(*) as n from docs')).n, 2);
});

test('file reopen preserves committed SQL data, defaults and indexes and releases sessions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cedar-db-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'file.cedar');
  let db = await open(path);
  try {
    await db.exec(`create table t(id serial primary key, k text unique, n int default 42 check(n>0));
      insert into t(k) values('first'); create index by_n on t(n)`);
    await assert.rejects(open(path), { code: '55P03' });
    const writer = db.connect();
    await writer.exec('begin; delete from t');
    await db.close();
    assert.equal(writer.closed, true);
    await assert.rejects(writer.query('select * from t'), { code: '08003' });
    db = await open(path);
    assert.deepEqual(await db.get("insert into t(k) values ('second') returning id,n"), { id: 2, n: 42 });
    assert.match(JSON.stringify((await db.query('explain select k from t where n=42')).values), /by_n/);
    assert.deepEqual((await db.query('select k from t order by id')).values, [['first'], ['second']]);
    await assert.rejects(db.exec('update t set n=0 where id=2'), { code: '23514' });
  } finally {
    await db.close();
  }
});

test('EXPLAIN is side-effect free, ANALYZE executes and the catalog reflects transactional DDL', async (t) => {
  const db = await fixture(t);
  await db.exec('create table points as select i as x, i*2 as y from generate_series(1,10) i');
  await db.exec('begin; create index by_x on points(x)');
  assert.deepEqual(await db.get("select indexname from pg_indexes where tablename='points'"), {
    indexname: 'by_x',
  });
  await db.exec('rollback');
  assert.deepEqual(await db.all('select * from pg_indexes'), []);
  await db.query('explain update points set y=0 where x=2');
  assert.deepEqual(await db.get('select y from points where x=2'), { y: 4 });
  const plan = await db.query('explain analyze update points set y=0 where x=2');
  assert.match(JSON.stringify(plan.values), /Actual rows: 1/);
  assert.deepEqual(await db.get('select y from points where x=2'), { y: 0 });
  assert.deepEqual(
    await db.all('select column_name from information_schema.columns order by ordinal_position'),
    [{ column_name: 'x' }, { column_name: 'y' }],
  );
});
