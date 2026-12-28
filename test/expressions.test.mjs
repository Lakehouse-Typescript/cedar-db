import test from 'node:test';
import assert from 'node:assert/strict';
import { CedarDB } from '../dist/index.js';

async function fixture(t) {
  const db = await CedarDB.open();
  t.after(() => db.close());
  return db;
}

test('TRY suppresses row conversion and arithmetic errors while preserving query errors', async (t) => {
  const db = await fixture(t);
  assert.deepEqual(
    (
      await db.query(`
    WITH data(s) AS (VALUES ('2'),('0'),('oops'),(NULL))
    SELECT try(1::numeric/s::int), coalesce(try(s::int), -1) FROM data
  `)
    ).values,
    [
      [0.5, 2],
      [null, 0],
      [null, -1],
      [null, -1],
    ],
  );
  assert.deepEqual(
    (
      await db.query(`SELECT try('2024-02-30'::date), try('{oops'::jsonb),
      try(2147483647+1), try(40000::smallint), try(1%0), try('long'::varchar(2)), 'long'::varchar(2)`)
    ).values,
    [[null, null, null, null, null, null, 'lo']],
  );
  await assert.rejects(db.query('select try(missing_column::int)'), { code: '42703' });
  await assert.rejects(db.query('select try((select i from generate_series(1,2) i))'), { code: '21000' });
  await assert.rejects(db.query('select try(sqrt(-1))'), { code: '2201E' });
  await assert.rejects(db.query('select sqrt()'), { code: '42883' });
  await assert.rejects(db.query('select count(1,2)'), { code: '42883' });
});

test('vector distances, dimensions and nearest neighbours', async (t) => {
  const db = await fixture(t);
  await db.exec(`
    CREATE EXTENSION IF NOT EXISTS vector;
    create table items(id int primary key, embedding vector(3));
    insert into items values (1,'[3,4,0]'), (2,'[0,1,0]'),(3,null)
  `);
  const nearest = await db.query('select id, embedding <-> $1::vector as d from items order by d limit 2', [
    [0, 0, 0],
  ]);
  assert.deepEqual(nearest.values, [
    [2, 1],
    [1, 5],
  ]);
  assert.deepEqual(
    (
      await db.query(`
    select vector_dims(embedding), vector_norm(embedding), embedding <#> '[1,0,0]',
      embedding <+> '[1,0,0]', embedding <=> '[3,4,0]'
    from items where id=1
  `)
    ).values,
    [[3, 5, -3, 6, 0]],
  );
  await assert.rejects(db.query("insert into items values (4,'[1,2]')"), { code: '22000' });
  await assert.rejects(db.query("select '[1]'::vector <-> '[1,2]'"), { code: '22000' });
  await assert.rejects(db.query('select $1::vector', [[1, Infinity]]), { code: '22P02' });
});

test('the SQL scanner preserves quoted values, nested comments and 64-bit integer literals', async (t) => {
  const db = await fixture(t);
  const results = await db.queryMany(`
    -- ; $14
    select 'ASOF JOIN $1; <->' AS "Mixed Case", $tag$'a; $88' /* */$tag$ as body;
    /* nested /* ; */ $3 */ select 9223372036854775807::bigint as max_id, -9223372036854775808::bigint as min_id;
    select 2-1, 4.1-0.1, -3-2, 4.5e-2, 5e2, -3e+2;
  `);
  assert.deepEqual(results[0].rows, [{ 'Mixed Case': 'ASOF JOIN $1; <->', body: "'a; $88' /* */" }]);
  assert.deepEqual(results[1].values, [[9223372036854775807n, -9223372036854775808n]]);
  assert.deepEqual(results[2].values, [[1, 3.9999999999999996, -5, 0.045, 500, -300]]);
  await assert.rejects(db.query('select 9223372036854775808'), { code: '22003' });
  await assert.rejects(db.query('select 1 /*'), { code: '42601' });
  await assert.rejects(db.query("select 'unfinished"), { code: '42601' });
  await assert.rejects(db.query('select $0'), { code: '42P02' });
});

test('boolean, array and null semantics agree on indexed and unindexed data', async (t) => {
  const db = await fixture(t);
  await db.exec(
    'create table flags(id int, active boolean); insert into flags values(1,true),(2,false),(3,null)',
  );
  for (const index of [false, true]) {
    if (index)
      await db.exec('create index flags_active on flags(active); create index flags_id on flags(id)');
    assert.deepEqual(await db.all('select id from flags where active=$1', ['false']), [{ id: 2 }]);
    assert.deepEqual(await db.all('select id from flags where id=any($1) order by id', [[2, 3]]), [
      { id: 2 },
      { id: 3 },
    ]);
    await assert.rejects(db.query('select id from flags where id=$1', ['oops']), { code: '22P02' });
    assert.deepEqual(
      (
        await db.query(`
      select active is distinct from true, active is not distinct from null, active or null, active and false
      from flags order by id`)
      ).values,
      [
        [false, false, true, false],
        [true, false, null, false],
        [true, true, null, false],
      ],
    );
  }
  assert.deepEqual(
    (
      await db.query(
        'select 1 in (2,null), 2 not in (2,null), 1 = all(array[1,null]), null = any($1::int[])',
        [[]],
      )
    ).values,
    [[null, false, null, false]],
  );
  await assert.rejects(db.query('select true and 123'), { code: '42804' });
});

test('timestamp bounds, date truncation and JSON operations keep their SQL types', async (t) => {
  const db = await fixture(t);
  await db.exec('create table events(ts timestamptz primary key, payload jsonb)');
  await db.copyFrom('events', undefined, [
    ['2025-03-05 01:00+01', { name: 'tea', order: { id: 1 } }],
    ['2025-03-05 02:00+01', { name: 'coffee', order: { id: 2 } }],
  ]);
  const query = `select date_trunc('day', ts) as day, extract(hour from ts) as h, payload->>'name' as name
    from events where ts between $1 and $2 and payload @> $3`;
  assert.deepEqual(await db.all(query, ['2025-03-05 00:00', '2025-03-05 01:00', { order: { id: 2 } }]), [
    { day: '2025-03-05T00:00:00.000Z', h: 1, name: 'coffee' },
  ]);
  assert.deepEqual(
    (await db.query("select $1::text[], $2::jsonb, '2024-02-29'::date", ['{a,NULL,"NULL"}', '"hello"']))
      .values,
    [[['a', null, 'NULL'], 'hello', '2024-02-29']],
  );
});
