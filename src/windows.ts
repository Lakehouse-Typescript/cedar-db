import type { Expr, ExprCall, OrderByStatement } from 'pgsql-ast-parser';
import { Accumulator, incremental } from './aggregate.js';
import { evaluate } from './expr.js';
import { isAggregateFunction } from './functions.js';
import { CedarError, unsupported, type Context, type Row, type Scope } from './types.js';
import { compare, key } from './values.js';

export function visitExpressions(node: unknown, visit: (expr: Expr) => boolean | void): void {
  if (!node || typeof node !== 'object') return;
  if ('type' in node && typeof node.type === 'string') {
    if (['select', 'with', 'with recursive', 'union', 'union all', 'values'].includes(node.type)) return;
    if (visit(node as Expr) === false) return;
  }
  for (const child of Object.values(node)) visitExpressions(child, visit);
}

export function compareKeys(a: Row, b: Row, order: OrderByStatement[]): number {
  for (let i = 0; i < order.length; i++) {
    const desc = order[i].order === 'DESC';
    if (a[i] == null || b[i] == null) {
      if (a[i] == null && b[i] == null) continue;
      const first = order[i].nulls ? order[i].nulls === 'FIRST' : desc;
      return (a[i] == null) === first ? -1 : 1;
    }
    const d = compare(a[i], b[i]);
    if (d !== 0) return desc ? -d : d;
  }
  return 0;
}

interface Entry {
  scope: Scope;
  sort: Row;
}

function offset(value: unknown, min: number): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw new CedarError('22023', 'invalid window function argument');
  return n;
}

function partition(call: ExprCall, entries: Entry[], order: OrderByStatement[], ctx: Context) {
  const name = call.function.name;
  const n = entries.length;
  const aggregate = isAggregateFunction(name);
  const arg = (i: number, j = 0) => evaluate(call.args[j], entries[i].scope, ctx);
  const rows: Row[] = [];
  const args = call.args.map((a, i): Expr =>
    a.type === 'ref' && a.name === '*' ? a : { type: 'ref', name: String(i) },
  );
  const columns = args.map((_, i) => ({ name: String(i), type: 'unknown' }));
  const plain = { ...call, over: undefined, filter: undefined, args };
  const state = incremental.has(name) ? new Accumulator(name) : undefined;
  let value: unknown = null;
  let dense = 0;
  let start = 0;
  while (start < n) {
    let end = start + 1;
    while (end < n && compareKeys(entries[start].sort, entries[end].sort, order) === 0) end++;
    dense++;
    // The default frame ends at the last peer, including ties. Advance the
    // common accumulators once per input row, even for large running totals.
    if (aggregate) {
      for (let i = start; i < end; i++) {
        if (call.filter && evaluate(call.filter, entries[i].scope, ctx) !== true) continue;
        const tuple = call.args.map((a, j) => (a.type === 'ref' && a.name === '*' ? 1 : arg(i, j)));
        if (state) state.add(tuple.length ? tuple[0] : 1);
        else rows.push(tuple);
      }
      value = state ? state.result() : evaluate(plain, { columns, row: [], group: rows }, ctx);
    }
    for (let i = start; i < end; i++) {
      let result: unknown;
      switch (name) {
        case 'row_number':
          result = i + 1;
          break;
        case 'rank':
          result = start + 1;
          break;
        case 'dense_rank':
          result = dense;
          break;
        case 'percent_rank':
          result = n === 1 ? 0 : start / (n - 1);
          break;
        case 'cume_dist':
          result = end / n;
          break;
        case 'ntile': {
          const buckets = offset(arg(0), 1);
          const size = Math.floor(n / buckets);
          const large = n % buckets;
          const split = large * (size + 1);
          result = 1 + (i < split ? Math.floor(i / (size + 1)) : large + Math.floor((i - split) / size));
          break;
        }
        case 'lag':
        case 'lead': {
          const distance = call.args[1] ? arg(i, 1) : 1;
          if (distance == null) {
            result = null;
            break;
          }
          const target = i + (name === 'lag' ? -1 : 1) * offset(distance, Number.MIN_SAFE_INTEGER);
          result = entries[target] ? arg(target) : call.args[2] ? arg(i, 2) : null;
          break;
        }
        case 'first_value':
          result = arg(0);
          break;
        case 'last_value':
          result = arg(end - 1);
          break;
        case 'nth_value': {
          const j = offset(arg(i, 1), 1) - 1;
          result = j < end ? arg(j) : null;
          break;
        }
        default:
          if (!aggregate) throw new CedarError('42883', `unknown window function "${name}"`);
          result = value;
      }
      (entries[i].scope.windows ??= new Map()).set(call, result);
    }
    start = end;
  }
}

const windowArity = new Map<string, [number, number]>([
  ['row_number', [0, 0]],
  ['rank', [0, 0]],
  ['dense_rank', [0, 0]],
  ['percent_rank', [0, 0]],
  ['cume_dist', [0, 0]],
  ['first_value', [1, 1]],
  ['last_value', [1, 1]],
  ['nth_value', [2, 2]],
  ['ntile', [1, 1]],
  ['lag', [1, 3]],
  ['lead', [1, 3]],
]);

export function computeWindows(expressions: Expr[], scopes: Scope[], ctx: Context) {
  const calls = new Set<ExprCall>();
  visitExpressions(expressions, (expr) => {
    if (expr.type !== 'call') return;
    if (expr.over) calls.add(expr);
    else if (windowArity.has(expr.function.name))
      throw new CedarError('42809', expr.function.name + ' requires OVER');
  });
  const byWindow = new Map<string, ExprCall[]>();
  for (const call of calls) {
    const name = call.function.name;
    const range = windowArity.get(name);
    if (!range && !isAggregateFunction(name))
      throw new CedarError('42809', `function "${name}" cannot be used with OVER`);
    if (range && (call.args.length < range[0] || call.args.length > range[1]))
      throw new CedarError('42883', `wrong number of arguments for ${name}`);
    if (range && call.filter) throw new CedarError('42809', 'FILTER requires an aggregate function');
    if (call.distinct === 'distinct' || call.orderBy?.length || call.withinGroup)
      unsupported('ordered or distinct window aggregate');
    const k = key(call.over);
    const group = byWindow.get(k);
    if (group) group.push(call);
    else byWindow.set(k, [call]);
  }
  // Window expressions with the same frame share one partition and sort.
  for (const group of byWindow.values()) {
    ctx.plan.push('Window Aggregate');
    const call = group[0];
    const order = call.over?.orderBy ?? [];
    const partitions = new Map<string, Entry[]>();
    for (const scope of scopes) {
      const k = key((call.over?.partitionBy ?? []).map((expr) => evaluate(expr, scope, ctx)));
      let entries = partitions.get(k);
      if (!entries) partitions.set(k, (entries = []));
      entries.push({ scope, sort: order.map((o) => evaluate(o.by, scope, ctx)) });
    }
    for (const entries of partitions.values()) {
      if (order.length) entries.sort((a, b) => compareKeys(a.sort, b.sort, order));
      for (const fn of group) partition(fn, entries, order, ctx);
    }
  }
  return calls.size > 0;
}
