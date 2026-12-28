import type { Expr, ExprRef, JoinClause } from 'pgsql-ast-parser';
import { evaluate, infer } from './expr.js';
import { CedarError, type Column, type Context, type Relation, type Row } from './types.js';
import { compare, key } from './values.js';

export function conjuncts(expr: Expr): Expr[] {
  return expr.type === 'binary' && expr.op === 'AND'
    ? [...conjuncts(expr.left), ...conjuncts(expr.right)]
    : [expr];
}

export function columnIndex(columns: Column[], ref: ExprRef): number {
  let match = -1;
  for (const [i, col] of columns.entries()) {
    if (
      col.name !== ref.name ||
      (ref.table ? col.table !== ref.table.name || col.unqualifiedOnly : col.qualifiedOnly)
    )
      continue;
    if (match !== -1) throw new CedarError('42702', `column "${ref.name}" is ambiguous`);
    match = i;
  }
  return match;
}

type Pair = { left: number; right: number };
type AsOf = Pair & { backward: boolean; inclusive: boolean };

function usingColumns(left: Column[], right: Column[], names: string[]): Pair[] {
  const find = (columns: Column[], name: string) => {
    const pos = columnIndex(columns, { type: 'ref', name });
    if (pos < 0) throw new CedarError('42703', `column "${name}" specified in USING clause does not exist`);
    return pos;
  };
  if (new Set(names).size !== names.length) throw new CedarError('42701', 'duplicate column in USING clause');
  return names.map((name) => ({ left: find(left, name), right: find(right, name) }));
}

// Keep the original keys available to qualified references. The visible
// USING key is coalesced so a full join can retain either unmatched side.
function mergeKeys(data: Relation, pairs: Pair[], width: number): Relation {
  if (!pairs.length) return data;
  const hidden = new Set(pairs.flatMap((p) => [p.left, p.right + width]));
  return {
    columns: [
      ...pairs.map((p) => ({
        name: data.columns[p.left].name,
        type: data.columns[p.left].type,
        unqualifiedOnly: true,
      })),
      ...data.columns.map((c, i) => (hidden.has(i) ? { ...c, qualifiedOnly: true } : c)),
    ],
    values: data.values.map((row) => [...pairs.map((p) => row[p.left] ?? row[p.right + width]), ...row]),
  };
}

function asofMatch(rows: Row[], lhs: Row, order: AsOf): Row[] {
  const t = lhs[order.left];
  if (t == null) return [];
  let lo = 0;
  let hi = rows.length;
  // The boundary is the upper bound for >= and <, the lower bound for > and <=.
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const d = compare(rows[mid][order.right], t);
    if (d < 0 || (d === 0 && order.backward === order.inclusive)) lo = mid + 1;
    else hi = mid;
  }
  const match = rows[order.backward ? lo - 1 : lo];
  return match ? [match] : [];
}

export function join(left: Relation, right: Relation, spec: JoinClause, ctx: Context): Relation {
  const columns = [...left.columns, ...right.columns];
  const width = left.columns.length;
  const asof = (spec as JoinClause & { asof?: boolean }).asof && !spec.using;
  const using = usingColumns(left.columns, right.columns, spec.using?.map((c) => c.name) ?? []);
  const pairs = [...using];
  let order: AsOf | undefined;
  if (spec.on && !['boolean', 'unknown'].includes(infer(spec.on, columns, ctx))) {
    throw new CedarError('42804', 'JOIN ON requires a boolean expression');
  }
  for (const term of spec.on ? conjuncts(spec.on) : []) {
    if (term.type === 'binary' && term.left.type === 'ref' && term.right.type === 'ref') {
      const a = columnIndex(columns, term.left);
      const b = columnIndex(columns, term.right);
      if (a >= 0 && b >= 0 && a < width !== b < width) {
        const pair = { left: Math.min(a, b), right: Math.max(a, b) - width };
        if (term.op === '=') {
          pairs.push(pair);
          continue;
        }
        if (asof && !order && ['>', '>=', '<', '<='].includes(term.op)) {
          order = {
            ...pair,
            backward: term.op.startsWith('>') === a < width,
            inclusive: term.op.endsWith('='),
          };
          continue;
        }
      }
    }
    if (asof)
      throw new CedarError(
        '42601',
        'ASOF JOIN expects one ordering comparison and optional equality comparisons',
      );
  }
  if (asof && !order)
    throw new CedarError('42601', 'ASOF JOIN needs an ordering comparison between the two inputs');
  ctx.plan.push(
    order ? 'ASOF Join' : pairs.length ? `Hash Join (${spec.type})` : `Nested Loop (${spec.type})`,
  );
  const hash = (row: Row, side: keyof Pair) => {
    const tuple = pairs.map((p) => row[p[side]]);
    return tuple.some((v) => v == null) ? undefined : key(tuple);
  };
  const buckets = new Map<string, Row[]>();
  if (pairs.length || order) {
    for (const row of right.values) {
      if (order && row[order.right] == null) continue;
      const k = hash(row, 'right');
      if (k === undefined) continue;
      const bucket = buckets.get(k);
      if (bucket) bucket.push(row);
      else buckets.set(k, [row]);
    }
    if (order) {
      const i = order.right;
      for (const bucket of buckets.values()) bucket.sort((a, b) => compare(a[i], b[i]));
    }
  }
  const outerLeft = !asof && (spec.type === 'LEFT JOIN' || spec.type === 'FULL JOIN');
  const outerRight = !asof && (spec.type === 'RIGHT JOIN' || spec.type === 'FULL JOIN');
  const matched = new Set<Row>();
  const values: Row[] = [];
  for (const lhs of left.values) {
    let candidates = right.values;
    if (pairs.length || order) {
      const k = hash(lhs, 'left');
      candidates = k === undefined ? [] : (buckets.get(k) ?? []);
      if (order) candidates = asofMatch(candidates, lhs, order);
    }
    let hasMatch = false;
    for (const rhs of candidates) {
      const row = [...lhs, ...rhs];
      if (spec.on && evaluate(spec.on, { columns, row }, ctx) !== true) continue;
      values.push(row);
      hasMatch = true;
      if (outerRight) matched.add(rhs);
    }
    if (!hasMatch && outerLeft) values.push([...lhs, ...Array(right.columns.length).fill(null)]);
  }
  if (outerRight) {
    for (const row of right.values) if (!matched.has(row)) values.push([...Array(width).fill(null), ...row]);
  }
  return mergeKeys({ columns, values }, using, width);
}
