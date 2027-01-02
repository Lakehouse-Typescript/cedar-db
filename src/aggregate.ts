import type { Expr, ExprCall } from 'pgsql-ast-parser';
import { evaluate } from './expr.js';
import { columnIndex } from './column-lookup.js';
import type { StoredRow } from './table.js';
import { CedarError, type Column, type Context, type Row, type Scope } from './types.js';
import { compare, finite, key } from './values.js';

export const incremental = new Set(['count', 'sum', 'avg', 'min', 'max']);

export class Accumulator {
  private count = 0;
  private value: unknown = null;

  constructor(private readonly name: string) {}

  add(x: unknown) {
    if (x == null) return;
    this.count++;
    switch (this.name) {
      case 'sum':
      case 'avg':
        if (typeof x !== 'bigint' && typeof x !== 'number')
          throw new CedarError('42883', this.name + ' requires numeric values');
        this.value =
          typeof x === 'bigint' ? BigInt((this.value ?? 0) as bigint) + x : finite(Number(this.value) + x);
        break;
      case 'min':
      case 'max':
        if (
          this.value == null ||
          (this.name === 'min' ? compare(x, this.value) < 0 : compare(x, this.value) > 0)
        )
          this.value = x;
        break;
    }
  }

  result() {
    if (this.name === 'count') return this.count;
    if (this.name === 'avg' && this.count) return Number(this.value) / this.count;
    return this.value;
  }
}

// The scan retains a representative row and fixed-size aggregate state per
// group. Expressions above the aggregate read results through the usual scope.
export function streamGroups(
  columns: Column[],
  rows: Iterable<StoredRow>,
  calls: ExprCall[],
  group: Expr[],
  where: Expr | null | undefined,
  ctx: Context,
): Scope[] {
  ctx.plan.push(group.length ? 'Streaming Hash Aggregate' : 'Streaming Aggregate');
  if (ctx.describe) return [];
  const input: Scope = { columns, row: [] };
  const reader = (expr: Expr) => {
    if (expr.type === 'ref') {
      if (expr.name === '*') return () => 1;
      const i = columnIndex(columns, expr);
      if (i >= 0) return () => input.row[i];
    }
    return () => evaluate(expr, input, ctx);
  };
  const keys = group.map(reader);
  const argumentsFor = calls.map((call) => {
    const read = reader(call.args[0]);
    const filter = call.filter;
    return filter ? () => (evaluate(filter, input, ctx) === true ? read() : null) : read;
  });
  const makeGroup = (row: Row) => ({ row, states: calls.map((c) => new Accumulator(c.function.name)) });
  const groups = new Map<string, ReturnType<typeof makeGroup>>();
  const single = keys.length ? undefined : makeGroup(Array(columns.length).fill(null));
  if (single) groups.set('', single);
  for (const row of rows) {
    input.row = row.values;
    if (where && evaluate(where, input, ctx) !== true) continue;
    let current = single;
    if (!current) {
      const k = key(keys.map((read) => read()));
      current = groups.get(k);
      if (!current) groups.set(k, (current = makeGroup(input.row)));
    }
    for (let i = 0; i < calls.length; ++i) current.states[i].add(argumentsFor[i]());
  }
  return Array.from(groups.values(), ({ row, states }) => ({
    columns,
    row,
    aggregates: new Map(calls.map((call, i) => [call, states[i].result()])),
  }));
}
