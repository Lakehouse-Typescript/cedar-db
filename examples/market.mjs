// Run `npm run demo` from the repository root.

import { CedarDB } from 'cedar-db';

const db = await CedarDB.open();
try {
  await db.exec(
    'CREATE TABLE quotes (symbol text, at_ms int, cents int, PRIMARY KEY(symbol, at_ms));' +
      'CREATE TABLE trades (id int PRIMARY KEY, symbol text, at_ms int, shares int CHECK (shares > 0))',
  );
  await db.copyFrom('quotes', undefined, [
    ['PINE', 100, 225],
    ['PINE', 200, 240],
    ['ASH', 125, 310],
  ]);
  await db.exec("INSERT INTO trades VALUES (1, 'PINE', 150, 4), (2, 'ASH', 130, 2)");

  // Price each trade using the most recent quote available at the time.
  const report = [
    'SELECT t.symbol, sum(t.shares * q.cents) AS turnover_cents',
    'FROM trades t ASOF JOIN quotes q ON t.symbol = q.symbol AND t.at_ms >= q.at_ms',
    'GROUP BY t.symbol ORDER BY t.symbol',
  ].join(' ');

  const snapshot = await db.transaction(
    async (reader) => {
      const before = await reader.all(report);
      await db.query('INSERT INTO trades VALUES ($1, $2, $3, $4)', [3, 'PINE', 210, 5]);
      const during = await reader.all(report);
      return { before, during };
    },
    { readOnly: true },
  );

  console.log(JSON.stringify({ ...snapshot, after: await db.all(report) }, null, 2));
} finally {
  await db.close();
}
