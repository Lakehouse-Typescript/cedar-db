# Cedar SQL, transactions and PostgreSQL drivers

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Features](FEATURES.md)

[Engine](#engine-and-sql) · [Shell and drivers](#shell-and-postgresql-drivers) · [Development](#development)

This independent project takes inspiration from [CedarDB](https://cedardb.com/), especially its [snapshot isolation](https://cedardb.com/docs/references/transactions/), [ASOF joins](https://cedardb.com/docs/references/advanced/asof_join/), and [TRY expressions](https://cedardb.com/docs/references/expressions/try/). It implements a subset of PostgreSQL-style SQL with its own TypeScript storage and execution engine. [pgsql-ast-parser](https://www.npmjs.com/package/pgsql-ast-parser) supplies the base syntax tree and [postgres-protocol](https://www.npmjs.com/package/postgres-protocol) supplies the wire protocol.

## Read a consistent report during writes

The [market example](examples/market.mjs) prices each trade using the latest quote for its symbol at or before the trade time. The ASOF operator partitions quotes by symbol, sorts each partition, and uses binary search to find one match per trade.

```sql
SELECT t.symbol, sum(t.shares * q.cents) AS turnover_cents
FROM trades t ASOF JOIN quotes q
  ON t.symbol = q.symbol AND t.at_ms >= q.at_ms
GROUP BY t.symbol ORDER BY t.symbol;
```

The example opens a read-only transaction, runs the report, commits a new trade from another session, and runs the report again. Both reads show 900 cents for PINE. The next transaction sees 2,100 cents.

| API | Behavior |
| --- | --- |
| `CedarDB.open(path?)` | Use memory by default, or a file such as `'market.cedar'`. |
| `db.connect()` | Create another session on the same store. |
| `db.query<T>(sql, params?)` | Return the last result with `rows`, positional `values`, ordered `columns`, `command`, and `rowCount`. |
| `db.queryMany(sql)` | Return each result of a script, in order. |
| `db.all<T>()`, `db.get<T>()`, `db.exec()` | Use the same arguments as `query` for all rows, the first row, or completion. |
| `db.sql` | Bind template expressions as numbered SQL parameters. |
| `db.describe(sql)`, `db.prepare<T>(sql)` | Inspect types or reuse a statement with `query`, `all`, `get`, and `close`. |
| `db.copyFrom(table, columns, rows)` | Load an iterable of tuples atomically. Pass `undefined` for schema order. |
| `db.transaction(fn, { readOnly })` | Use the private session passed to the callback. Return to commit or throw to roll back. The default allows writes. |
| `db.close()` | End all sessions and checkpoint the file. |

Each connection also supports explicit `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `ROLLBACK TO`, and `RELEASE`. A script runs in one implicit transaction by default. Parameter binding takes a single statement. Results use the last column of each name in `rows` and preserve every column in `values`. Generic row types describe the shape expected by the caller.

## Engine and SQL

- **Storage.** Immutable balanced trees hold rows, primary keys, unique constraints, and secondary indexes. Equality, compound-prefix, and bounded range scans share the transaction snapshot. A write copies the changed tree paths.
- **Concurrency.** A transaction reads its starting snapshot plus its own edits. Writers on distinct rows can commit independently. Competing row writes fail immediately with SQLSTATE `40001`. Retry the whole transaction on a fresh snapshot. A statement error in an explicit transaction requires rollback or recovery to a savepoint. Use `SELECT ... FOR UPDATE SKIP LOCKED` to reserve available work.
- **Durability.** One process owns a file, with multiple sessions per open database. Each committed edit frame has a checksum and is synced before publication. Reopening replays complete frames and recovers an interrupted final append. Checkpoints replace the file atomically. The working set fits in memory and query execution and disk sync run on the calling thread.
- **Writes.** Create tables, including `CREATE TABLE AS`, and create or drop indexes. Use primary, unique, not-null, check, and restrictive foreign-key constraints. Insert values or query results, update, delete, truncate, or upsert using `ON CONFLICT`. Use `RETURNING` to read affected rows.
- **Reports.** Single-table reports can compute counts, sums, averages, minima and maxima in a single scan with one accumulator per group. Use joins, CTEs, recursive unions, correlated subqueries, grouping, `HAVING`, `FILTER`, `DISTINCT ON`, ordered aggregates, window ranks and running totals. Inspect physical steps with `EXPLAIN`. `EXPLAIN ANALYZE` executes the statement and includes its row count.
- **Values.** Bind booleans, numbers, strings, dates, JSON objects, and arrays. SQL `bigint` uses JavaScript `bigint`. Counts and sums of ordinary integers use numbers. `numeric` uses JavaScript floating-point arithmetic. For exact monetary arithmetic, use integer minor units within the safe range. Dates use ISO calendar strings. Timestamps preserve microseconds in UTC ISO strings, PostgreSQL binary parameters and results, and text or CSV COPY. Bind a string such as `2025-02-03T10:00:00.123456Z` for all six digits. JavaScript `Date` values retain millisecond precision.
- **Vectors.** Store single-precision vectors, optionally with a fixed dimension. Exact similarity search supports Euclidean distance `<->`, cosine distance `<=>`, negative inner product `<#>`, and Manhattan distance `<+>`.

```sql
CREATE TABLE notes (id int PRIMARY KEY, embedding vector(3));
INSERT INTO notes VALUES (1, '[1,0,0]'), (2, '[0,1,0]');
SELECT id, embedding <=> '[1,0,0]' AS distance FROM notes ORDER BY distance LIMIT 1;

WITH raw(s) AS (VALUES ('42'), ('oops'))
SELECT s, try(s::int) AS parsed FROM raw;
```

For catalog discovery, query `information_schema.tables`, `information_schema.columns`, `pg_tables`, and `pg_indexes`. User tables live in the public schema. Errors are `CedarError` instances with a SQLSTATE `code`.

## Shell and PostgreSQL drivers

The installed package provides the `cedar-db` command and its `cedar-ts` alias. From a checkout, run the same commands with `node dist/cli.js`.

```sh
node dist/cli.js market.cedar
node dist/cli.js market.cedar -f setup.sql --json -c 'SELECT * FROM orders'
node dist/cli.js market.cedar --serve --port 5433
psql 'host=127.0.0.1 port=5433 dbname=cedar user=cedar sslmode=disable' -c 'SELECT version()'
```

The shell accepts piped SQL, repeatable `-f` and `-c` options, and interactive multiline statements ending in a semicolon. Use `.quit` to exit. JSON output represents big integers as decimal strings.

The server binds to `127.0.0.1`. The default trusts local clients, who have full access to the database. Set `CEDAR_PASSWORD` in the shell environment for SCRAM authentication. The programmatic API also accepts a specific login name.

PostgreSQL clients can transfer data with standalone `COPY table [(columns)] FROM STDIN` and `COPY table [(columns)] TO STDOUT` statements. Use tab-delimited text or `WITH (FORMAT CSV, HEADER true)`. Imports process batches of 512 rows inside one transaction. Exports encode rows from a materialized result. For example, in psql run the following commands.

```sql
CREATE TABLE products (id integer PRIMARY KEY, name text);
\copy products FROM 'products.csv' WITH (FORMAT CSV, HEADER true)
SELECT count(*) FROM products;
```

To share the embedded database with a local client from JavaScript, start a listener on an available port.

```js
import { open, startServer } from 'cedar-db';

const db = await open('market.cedar');
const server = await startServer(db, { user: 'cedar', password: process.env.CEDAR_PASSWORD });
console.log(server.port); // An available local port
// Connect clients here. On shutdown, close the listener before the database.
await server.close();
await db.close();
```

## Development

`npm test` builds the package and runs local tests. `npm run check` also checks types, formatting, and an isolated installation of the npm archive. `npm run test:reference` runs the shared SQL workload against a temporary PostgreSQL cluster on a private Unix socket. It finds the PostgreSQL tools through `pg_config` or `PG_BINDIR`.
