# cedar-db - Embedded SQL with PostgreSQL syntax and snapshot transactions

Run PostgreSQL-style SQL in Node.js and read a consistent snapshot while other sessions write. This independent TypeScript implementation draws on [CedarDB](https://cedardb.com/). Keep tables in memory or in a local file, and query them from TypeScript or a local PostgreSQL client.

Node.js 22.15+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/cedar-db/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/cedar-db/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

What was the price when each trade went through? The [market example](examples/market.mjs) uses an `ASOF JOIN` to find the most recent quote as of each trade. Run it from the repository root.

```sh
npm ci
npm run demo
node dist/cli.js --json -c 'SELECT sum(i) AS total FROM generate_series(1, 100) i'
```

PINE starts at `900` cents. A second session adds a trade worth `1200` cents while the first session is reading. The reader keeps its snapshot, so `before` and `during` both show `900`. The next read, `after`, shows `2100`.

The final shell command sums the integers from 1 to 100 and prints `[{"total":5050}]`.

### Update orders in a transaction

Save this as `orders.mts` in the repository root and run `node --experimental-strip-types orders.mts`. The update and insert commit together, bringing the Oslo total to `1250` cents.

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

## Command line

After `npm run build`, use `node dist/cli.js --help` for options or `node dist/cli.js --version` to check the version. The installed command is `cedar-db`.

Try `node dist/cli.js :memory: -c "SELECT 40 + 2 AS answer" --json`. The single value, `42`, makes it easy to check how a script receives a column name and a number.

[SQL and transaction guide](GUIDE.md) · [Shell and PostgreSQL drivers](GUIDE.md#shell-and-postgresql-drivers) · [Development](GUIDE.md#development)

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `cedar-db`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `cedar-db` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/cedar-db" --version
```
