import test from 'node:test';
import assert from 'node:assert/strict';
import { CedarDB } from '../dist/index.js';

async function database(t) {
  const db = await CedarDB.open();
  t.after(() => db.close());
  return db;
}

test('grouped CTEs, filters, HAVING, aliases and positional ordering', async (t) => {
  const db = await database(t);
  await db.exec(`
    create table sales(id int primary key, city text, amount int);
    insert into sales values (1,'Oslo',4),(2,'Oslo',6),(3,'Paris',7),(4,'Paris',null),(5,'Rome',1)
  `);
  assert.deepEqual(
    await db.all(
      `
    with report(city_name, total, paid, high) as (
      select upper(city) as destination, sum(amount), count(amount), count(*) filter (where amount > $1)
      from sales group by destination having count(*) >= 2
    )
    select * from report order by 2 desc
  `,
      [5],
    ),
    [
      { city_name: 'OSLO', total: 10, paid: 2, high: 1 },
      { city_name: 'PARIS', total: 7, paid: 1, high: 1 },
    ],
  );
  assert.deepEqual(await db.get('select sum(amount) s, count(*) n from sales where false'), {
    s: null,
    n: 0,
  });
  assert.deepEqual(await db.all('select city, count(*) n from sales where false group by 1'), []);
  await assert.rejects(db.query('select city, sum(amount) from sales'), { code: '42803' });
  await assert.rejects(db.query('select count(*) from sales where sum(amount) > 0'), { code: '42803' });
  await assert.rejects(db.query('select amount from sales order by 2'), { code: '42P10' });
});

test('outer hash joins preserve nulls, duplicate matches and qualified USING columns', async (t) => {
  const db = await database(t);
  await db.exec(`
    create table customers(id int, city text);
    create table invoices(id int, amount int);
    insert into customers values (1,'Oslo'),(2,'Bern'),(null,'Rome');
    insert into invoices values (1,4),(1,5),(3,8),(null,9)
  `);
  const result = await db.query(`
    select *, c.id as left_id, i.id as right_id
    from customers c full join invoices i using (id)
    order by id, amount
  `);
  assert.deepEqual(
    result.columns.map((c) => c.name),
    ['id', 'city', 'amount', 'left_id', 'right_id'],
  );
  assert.deepEqual(result.values, [
    [1, 'Oslo', 4, 1, 1],
    [1, 'Oslo', 5, 1, 1],
    [2, 'Bern', null, 2, null],
    [3, null, 8, null, 3],
    [null, null, 9, null, null],
    [null, 'Rome', null, null, null],
  ]);
  assert.deepEqual(
    await db.all(`
    select c.city, i.amount from customers c left join invoices i on i.id = c.id and i.amount > 4 order by c.city
  `),
    [
      { city: 'Bern', amount: null },
      { city: 'Oslo', amount: 5 },
      { city: 'Rome', amount: null },
    ],
  );
  await assert.rejects(db.query('select id from customers c join invoices i on c.id = i.id'), {
    code: '42702',
  });
});

test('ASOF joins choose the closest value per key in both directions', async (t) => {
  const db = await database(t);
  await db.exec(`
    create table trades(sym text, ts int);
    create table prices(sym text, ts int, price int);
    insert into trades values ('a',9),('a',4),('b',4),('c',6),('a',1),('a',null);
    insert into prices values ('a',10,100),('a',2,20),('b',3,31),('a',4,40),('a',null,99)
  `);
  const match = async (condition) =>
    (
      await db.query(`
    select t.sym,t.ts,p.price from trades t asof join prices p
    on t.sym=p.sym and ${condition} order by 1,2
  `)
    ).values;
  assert.deepEqual(await match('t.ts >= p.ts'), [
    ['a', 4, 40],
    ['a', 9, 40],
    ['b', 4, 31],
  ]);
  assert.deepEqual(await match('p.ts < t.ts'), [
    ['a', 4, 20],
    ['a', 9, 40],
    ['b', 4, 31],
  ]);
  assert.deepEqual(await match('t.ts <= p.ts'), [
    ['a', 1, 20],
    ['a', 4, 40],
    ['a', 9, 100],
  ]);
  assert.deepEqual(await match('p.ts > t.ts'), [
    ['a', 1, 20],
    ['a', 4, 100],
    ['a', 9, 100],
  ]);
  await assert.rejects(db.query('select * from trades t asof join prices p on t.sym = p.sym'), {
    code: '42601',
  });
  await assert.rejects(match('t.ts >= p.ts and t.ts < p.price'), { code: '42601' });
});

test('window ranks and running aggregates preserve input order and include all peers', async (t) => {
  const db = await database(t);
  const result = await db.query(`
    select id,
      row_number() over(partition by k order by v) as rn,
      rank() over(partition by k order by v) as r,
      dense_rank() over(partition by k order by v) as dr,
      lag(v,1,-1) over(partition by k order by v) as prev,
      sum(v) over(partition by k order by v) as running,
      avg(v) over(partition by k) as average,
      count(*) over() as total
    from (values (1,'a',5),(2,'b',8),(3,'a',2),(4,'a',2)) s(id,k,v)
    order by id
  `);
  assert.deepEqual(result.values, [
    [1, 3, 3, 2, 2, 9, 3, 4],
    [2, 1, 1, 1, -1, 8, 8, 4],
    [3, 1, 1, 1, -1, 4, 3, 4],
    [4, 2, 1, 1, 2, 4, 3, 4],
  ]);
  assert.deepEqual(
    (
      await db.query(`
    select k, sum(n) as subtotal, sum(sum(n)) over(order by k) as running
    from (values (1,4),(1,3),(2,8)) s(k,n) group by k order by 1
  `)
    ).values,
    [
      [1, 7, 7],
      [2, 8, 15],
    ],
  );
});

test('set operators, recursive CTEs and function sources', async (t) => {
  const db = await database(t);
  assert.deepEqual(
    await db.all(`
    with recursive r(n) as (select 1 union all select n + 1 from r where n < 4)
    select n from r union select 2 order by n desc limit 3 offset 1
  `),
    [{ n: 3 }, { n: 2 }, { n: 1 }],
  );
  assert.deepEqual(await db.all('select generate_series(5,1,-2) as n'), [{ n: 5 }, { n: 3 }, { n: 1 }]);
  assert.deepEqual((await db.query('select * from unnest(array[2,4,6]) with ordinality as x(v,n)')).values, [
    [2, 1],
    [4, 2],
    [6, 3],
  ]);
  assert.deepEqual(
    (
      await db.query(`
    select i,j from generate_series(1,3) t(i) cross join lateral generate_series(1,i) u(j) order by 1,2
  `)
    ).values,
    [
      [1, 1],
      [2, 1],
      [2, 2],
      [3, 1],
      [3, 2],
      [3, 3],
    ],
  );
  await assert.rejects(db.query('select * from generate_series(1,4,0)'), { code: '22023' });
  await assert.rejects(db.query('select 1 union all select 1, 2'), { code: '42601' });
});

test('correlated subqueries and DISTINCT ON apply ordering before pagination', async (t) => {
  const db = await database(t);
  await db.exec(`
    create table orders(id int primary key, customer int, amount int);
    insert into orders values (1,1,50),(2,2,60),(3,1,40),(4,3,null),(5,2,70)
  `);
  assert.deepEqual(
    await db.all(`
    select x.i, (select max(amount) from orders o where o.customer = x.i) as peak
    from generate_series(1,4) x(i)
    where exists(select 1 from orders o where o.customer = x.i)
    order by peak desc nulls last
  `),
    [
      { i: 2, peak: 70 },
      { i: 1, peak: 50 },
      { i: 3, peak: null },
    ],
  );
  assert.deepEqual(
    await db.all(
      `
    select distinct on (customer) customer,id from orders
    order by customer, amount desc nulls last limit $1 offset $2
  `,
      [1, 1],
    ),
    [{ customer: 2, id: 5 }],
  );
  await assert.rejects(db.query('select id from orders limit -1'), { code: '2201W' });
});

test('compound index prefix scans preserve residual filters and report the plan', async (t) => {
  const db = await database(t);
  await db.exec(`
    create table events(tenant int, id int, amount int, primary key(tenant,id));
    insert into events values (1,2,9),(1,3,10),(2,5,11)
  `);
  const query = 'select id from events where $1=tenant and amount >= 10 order by id';
  assert.deepEqual(await db.all(query, [1]), [{ id: 3 }]);
  assert.match(JSON.stringify((await db.query('explain ' + query, [1])).values), /Index Scan/);
  assert.deepEqual(
    (
      await db.query(`
    select column_name,ordinal_position from information_schema.columns where table_name='events' order by 2
  `)
    ).values,
    [
      ['tenant', 1],
      ['id', 2],
      ['amount', 3],
    ],
  );
});

test('LIMIT stops simple series scans while aggregate windows retain their entire frame', async (t) => {
  const db = await database(t);
  assert.deepEqual(
    (await db.query('select i from generate_series(1,1000000) s(i) limit 2 offset 3')).values,
    [[4], [5]],
  );
  assert.deepEqual(
    (await db.query('select i, count(*) over() as n from generate_series(1,12) s(i) limit 2')).values,
    [
      [1, 12],
      [2, 12],
    ],
  );
  assert.deepEqual(await db.all('select 1 / 0 as n limit 0'), []);
  assert.deepEqual((await db.query('select 1 union all select 1 union select 2 order by 1 desc')).values, [
    [2],
    [1],
  ]);
  assert.deepEqual((await db.query('select 1 union all (select 2 limit 0)')).values, [[1]]);
  await assert.rejects(db.query('select lag() over()'), { code: '42883' });
});

test('ordered row locking skips only rows claimed by a concurrent transaction', async (t) => {
  const db = await database(t);
  await db.exec('create table queue(id int primary key); insert into queue values (3),(1),(2)');
  const a = db.connect();
  const b = db.connect();
  try {
    await a.exec('begin');
    await b.exec('begin');
    const next = 'select id from queue order by id limit 1 for update skip locked';
    assert.deepEqual((await a.query(next)).values, [[1]]);
    assert.deepEqual((await b.query(next)).values, [[2]]);
    await a.exec('rollback');
    assert.deepEqual((await b.query(next)).values, [[1]]);
    await b.exec('commit');
  } finally {
    await a.close();
    await b.close();
  }
});

test('range scans handle equality prefixes, reversed bounds, BETWEEN and writes', async (t) => {
  const db = await database(t);
  await db.exec(`
    create table ticks(sym text, ts int, n int);
    create index by_symbol on ticks(sym,ts);
    insert into ticks values ('x',1,1),('x',2,2),('x',3,2),('x',4,3),('x',null,0),('y',2,2)
  `);
  const select = 'select ts from ticks q where q.sym=$1 and $2 < q.ts and q.ts <= $3 order by ts';
  assert.deepEqual((await db.query(select, ['x', 1, 3])).values, [[2], [3]]);
  assert.match(
    JSON.stringify((await db.query('explain ' + select, ['x', 1, 3])).values),
    /Index Range Scan using by_symbol/,
  );
  assert.deepEqual(
    (await db.query("select ts from ticks where sym='x' and ts between 2 and 4 and n=2 order by ts")).values,
    [[2], [3]],
  );
  assert.deepEqual((await db.query("select ts from ticks where sym='x' and ts > 3 and ts < 2")).values, []);
  assert.deepEqual((await db.query("select ts from ticks where sym='x' and ts > $1", [null])).values, []);
  assert.equal((await db.query("update ticks set n=10 where sym='x' and ts>=2 and 4>ts")).rowCount, 2);
  assert.equal((await db.query("delete from ticks where sym='x' and ts between 3 and 4")).rowCount, 2);
  assert.deepEqual((await db.query('select * from ticks order by sym,ts')).values, [
    ['x', 1, 1],
    ['x', 2, 10],
    ['x', null, 0],
    ['y', 2, 2],
  ]);
});

test('single-pass table aggregates agree with derived input across indexed slices and null groups', async (t) => {
  const db = await database(t);
  await db.exec(`
    create table readings(id int primary key, station text, sample int, units bigint);
    insert into readings values
      (1,'a',3,9007199254740993),(2,'a',null,4),(3,'b',8,5),(4,'b',1,null),
      (5,'c',null,null),(6,null,2,5),(7,null,3,6),(8,'d',12,1)
  `);
  const sql = (source) => `
    select station, count(*) n, count(sample) valid, min(sample) lo, max(sample) hi,
           sum(units) total, avg(sample) mean, coalesce(sum(sample * 2) filter(where sample >= 3),0) scaled
    from ${source} where id between $1 and $2 and (sample is null or sample <> 12)
    group by station having count(*) >= 1 order by max(sample) desc nulls last, station
  `;
  const viaTable = sql('readings');
  const viaDerived = sql('(select * from readings) r');
  const rows = (await db.query(viaTable, [1, 8])).values;
  assert.deepEqual(rows, (await db.query(viaDerived, [1, 8])).values);
  assert.deepEqual(rows, [
    ['b', 2, 2, 1, 8, 5n, 4.5, 16],
    ['a', 2, 1, 3, 3, 9007199254740997n, 3, 6],
    [null, 2, 2, 2, 3, 11n, 2.5, 6],
    ['c', 1, 0, null, null, null, null, 0],
  ]);
  const plan = async (stmt) => (await db.query('explain ' + stmt, [1, 8])).values.flat().join('\n');
  assert.match(await plan(viaTable), /Index Range Scan.*\nFilter\nStreaming Hash Aggregate/);
  assert.doesNotMatch(await plan(viaDerived), /Streaming/);
  assert.deepEqual((await db.query(viaTable, [9, 11])).values, []);
  const aggregate =
    'select count(*) n, count(sample), sum(sample), avg(sample), min(units), max(units) from readings where id > 10';
  assert.deepEqual((await db.query(aggregate)).values, [[0, 0, null, null, null, null]]);
  assert.match(JSON.stringify((await db.query('explain ' + aggregate)).values), /Streaming Aggregate/);
  assert.doesNotMatch(
    JSON.stringify((await db.query('explain select count(distinct sample) from readings')).values),
    /Streaming/,
  );
  assert.deepEqual((await db.query('select count(distinct sample) from readings')).values, [[5]]);
  await assert.rejects(db.query('select sum(station) from readings'), { code: '42883' });
  await assert.rejects(db.query('select station, sum(units) from readings'), { code: '42803' });
});
