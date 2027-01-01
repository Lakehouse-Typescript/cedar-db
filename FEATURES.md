# Cedar features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](GUIDE.md)

## Query changing data

- Match each trade to the latest quote available at trade time with an `ASOF JOIN` in the [market example](examples/market.mjs).
- Build reports with window functions, grouped aggregates and common table expressions. Run `EXPLAIN ANALYZE` to see how the engine executes the [query plan](GUIDE.md#engine-and-sql).

## Work with snapshots

- Open an in-memory database or a local file and create several sessions on the same store.
- [Keep a report consistent](GUIDE.md#read-a-consistent-report-during-writes) across reads while another session commits changes. Start a new transaction to see the latest trades.

## Connect local tools

- Bind values with tagged SQL templates and load rows in one transaction with `copyFrom`.
- Use the [shell or a PostgreSQL client](GUIDE.md#shell-and-postgresql-drivers) to query the same database and exchange CSV files with `psql`.
