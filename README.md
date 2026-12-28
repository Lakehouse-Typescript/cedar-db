# cedar-db — Embedded SQL and snapshot transactions

Run PostgreSQL-style queries and transactions over the same tables in Node.js. `cedar-db` is an independent TypeScript implementation inspired by [CedarDB](https://cedardb.com/). Store data in memory or a local file and query it directly or through a PostgreSQL client over loopback.

Node.js 22.15+ · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/cedar-db/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/cedar-db/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

In this checkout, the [market example](examples/market.mjs) uses an ASOF join to match each trade with the most recent quote available at that moment.

```sh
npm ci
npm run demo
node dist/cli.js --json -c 'SELECT sum(i) AS total FROM generate_series(1, 100) i'
```

Two reads in one transaction show 900 cents for PINE, even as a separate session adds a trade. The next transaction sees 2,100 cents. The shell query returns `[{"total":5050}]`.

To try a smaller transaction, save this as `orders.mts` in the checkout and run `node --experimental-strip-types orders.mts`.

```ts
import { CedarDB } from 'cedar-db';

const db = await CedarDB.open();
try {
  await db.exec('CREATE TABLE orders (id int PRIMARY KEY, city text, cents int CHECK (cents > 0))');
  await db.copyFrom('orders', ['id', 'city', 'cents'], [
    [1, 'Oslo', 900],
    [2, 'Bern', 550],
  ]);

  await db.transaction(async (tx) => {
    await tx.sql`UPDATE orders SET cents = cents + ${100} WHERE id = ${1}`;
    await tx.query('INSERT INTO orders VALUES ($1, $2, $3)', [3, 'Oslo', 250]);
  });

  type Total = { city: string; total: number };
  const totals = await db.all<Total>(
    'SELECT city, sum(cents) AS total FROM orders GROUP BY city ORDER BY total DESC',
  );
  console.log(totals); // Oslo 1250, Bern 550
} finally {
  await db.close();
}
```

Use `npm pack` to build a local archive for another project.

[SQL and transaction guide](GUIDE.md) · [Shell and PostgreSQL drivers](GUIDE.md#shell-and-postgresql-drivers) · [Development](GUIDE.md#development)
