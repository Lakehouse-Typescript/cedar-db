import type {
  Expr,
  ExprCall,
  LimitStatement,
  OrderByStatement,
  SelectFromStatement,
  SelectFromUnion,
  SelectStatement,
  SelectedColumn,
  TableAliasName,
  WithStatementBinding,
} from 'pgsql-ast-parser';
import { incremental, streamGroups } from './aggregate.js';
import { evaluate, hint, infer, isAggregate, project } from './expr.js';
import { isAggregateFunction } from './functions.js';
import { columnIndex } from './column-lookup.js';
import { alias, sources, type Locks } from './sources.js';
import {
  CedarError,
  unsupported,
  type Column,
  type Context,
  type Relation,
  type Row,
  type Scope,
} from './types.js';
import { cast, key } from './values.js';
import { compareKeys, computeWindows, visitExpressions } from './windows.js';
export { scan } from './sources.js';

function commonType(types: string[]): string {
  const concrete = [...new Set(types.filter((t) => t !== 'unknown'))];
  const numeric = ['smallint', 'integer', 'bigint', 'numeric', 'real', 'double precision'];
  if (concrete.length < 2) return concrete[0] ?? 'unknown';
  if (concrete.every((t) => numeric.includes(t)))
    return numeric[Math.max(...concrete.map((t) => numeric.indexOf(t)))];
  throw new CedarError('42804', `incompatible column types ${concrete.join(' and ')}`);
}

function unique(rows: Row[]): Row[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const k = key(row);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function valuesOf(tuples: Expr[][], ctx: Context): Relation {
  if (tuples.some((t) => t.length !== tuples[0].length))
    throw new CedarError('42601', 'VALUES lists must all have the same length');
  const types = tuples.map((row) => row.map((expr) => infer(expr, [], ctx)));
  const columns = (tuples[0] ?? []).map((_, i) => ({
    name: `column${i + 1}`,
    type: commonType(types.map((t) => t[i])),
  }));
  const values = ctx.describe
    ? []
    : tuples.map((tuple, r) =>
        tuple.map((expr, i) => {
          const value = evaluate(expr, { columns: [], row: [] }, ctx);
          return types[r][i] === columns[i].type ? value : cast(value, columns[i].type);
        }),
      );
  ctx.plan.push('Values Scan');
  return { columns, values };
}

function cte(statement: WithStatementBinding, ctx: Context): Relation {
  if (statement.type === 'insert' || statement.type === 'delete' || statement.type === 'update')
    unsupported('data-modifying WITH');
  return select(statement, ctx);
}

function recursive(stmt: Extract<SelectStatement, { type: 'with recursive' }>, ctx: Context): Relation {
  const {
    alias: { name },
    columnNames,
    bind,
  } = stmt;
  const initial = alias(select(bind.left, ctx), name, columnNames);
  const all = bind.type === 'union all';
  const values = all ? initial.values.slice() : unique(initial.values);
  let batch = values.slice();
  const seen = new Set(all ? [] : values.map(key));
  ctx.plan.push('Recursive Union');
  for (let iteration = 0; ; iteration++) {
    if (iteration === 10000) throw new CedarError('54001', 'recursive query exceeded 10000 iterations');
    ctx.ctes.set(name, { columns: initial.columns, values: batch });
    const next = select(bind.right, { ...ctx, plan: iteration ? [] : ctx.plan });
    if (next.columns.length !== initial.columns.length)
      throw new CedarError('42601', 'recursive query column count mismatch');
    batch = next.values.filter((row) => {
      if (all) return true;
      const k = key(row);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (!batch.length) break;
    for (const row of batch) values.push(row);
  }
  ctx.ctes.set(name, { columns: initial.columns, values });
  return cte(stmt.in, ctx);
}

function limits(limit: LimitStatement | null | undefined, ctx: Context) {
  const read = (expr: Expr | null | undefined, fallback: number, clause: string) => {
    if (!expr) return fallback;
    hint(expr, 'bigint', ctx);
    if (ctx.describe) return fallback;
    const v = evaluate(expr, { columns: [], row: [] }, ctx);
    if (v == null) return fallback;
    if (!Number.isSafeInteger(Number(v)) || Number(v) < 0) {
      throw new CedarError(
        clause === 'LIMIT' ? '2201W' : '2201X',
        `${clause} must be a non-negative integer`,
      );
    }
    return Number(v);
  };
  return { offset: read(limit?.offset, 0, 'OFFSET'), limit: read(limit?.limit, Infinity, 'LIMIT') };
}

function outputIndex(expr: Expr, columns: Column[]): number {
  if (expr.type === 'integer') {
    if (expr.value < 1 || expr.value > columns.length)
      throw new CedarError('42P10', `ORDER BY position ${expr.value} is not in select list`);
    return expr.value - 1;
  }
  return expr.type === 'ref' && !expr.table ? columnIndex(columns, expr) : -1;
}

function union(stmt: SelectFromUnion, ctx: Context): Relation {
  // The parser attaches trailing ORDER BY/LIMIT to the rightmost SELECT.
  let order: OrderByStatement[] = [];
  let limit: LimitStatement | null | undefined;
  function detach(s: SelectStatement): SelectStatement {
    if ((s as { parenthesized?: boolean }).parenthesized) return s;
    if (s.type === 'union' || s.type === 'union all') return { ...s, right: detach(s.right) };
    if (s.type !== 'select') return s;
    order = s.orderBy ?? [];
    limit = s.limit;
    return { ...s, orderBy: undefined, limit: undefined };
  }
  // The grammar builds chains right-to-left. A UNION following UNION ALL
  // must eliminate duplicates from every preceding, unparenthesized branch.
  while (
    (stmt.right.type === 'union' || stmt.right.type === 'union all') &&
    !(stmt.right as { parenthesized?: boolean }).parenthesized
  ) {
    const { left, right, type } = stmt;
    stmt = { type: right.type, left: { type, left, right: right.left }, right: right.right };
  }
  const left = select(stmt.left, ctx);
  const right = select(detach(stmt.right), ctx);
  if (left.columns.length !== right.columns.length)
    throw new CedarError('42601', 'each UNION query must have the same number of columns');
  const columns = left.columns.map((col, i) => ({
    name: col.name,
    type: commonType([col.type, right.columns[i].type]),
  }));
  const convert = (input: Relation) =>
    input.values.map((row) =>
      row.map((v, i) => (columns[i].type === input.columns[i].type ? v : cast(v, columns[i].type))),
    );
  let values = convert(left).concat(convert(right));
  ctx.plan.push(stmt.type === 'union' ? 'Union Distinct' : 'Union All');
  if (stmt.type === 'union') values = unique(values);
  if (order.length) {
    const indexes = order.map((o) => outputIndex(o.by, columns));
    if (indexes.includes(-1)) throw new CedarError('42703', 'ORDER BY needs a UNION output column');
    const keys = (row: Row) => indexes.map((i) => row[i]);
    values.sort((a, b) => compareKeys(keys(a), keys(b), order));
    ctx.plan.push('Sort');
  }
  if (limit) ctx.plan.push('Limit');
  const bounds = limits(limit, ctx);
  return { columns, values: values.slice(bounds.offset, bounds.offset + bounds.limit) };
}

function grouping(expr: Expr, items: SelectedColumn[], columns: Column[]): Expr {
  if (expr.type === 'integer') {
    const col = items[expr.value - 1];
    if (!col) throw new CedarError('42P10', `GROUP BY position ${expr.value} is not in select list`);
    return col.expr;
  }
  if (expr.type === 'ref' && !expr.table && columnIndex(columns, expr) === -1) {
    const match = items.filter((c) => c.alias?.name === expr.name);
    if (match.length > 1) throw new CedarError('42702', `GROUP BY column "${expr.name}" is ambiguous`);
    if (match.length) return match[0].expr;
  }
  return expr;
}

function validateGrouping(exprs: Expr[], group: Expr[], columns: Column[]) {
  const grouped = new Set(group.map(key));
  const refs = new Set(group.flatMap((e) => (e.type === 'ref' ? [columnIndex(columns, e)] : [])));
  visitExpressions(exprs, (expr) => {
    if (expr.type === 'call' && isAggregateFunction(expr.function.name)) {
      if (!expr.over) return false;
      if (expr.args[0]?.type === 'ref' && expr.args[0].name === '*') {
        validateGrouping(
          [
            ...(expr.over.partitionBy ?? []),
            ...(expr.over.orderBy ?? []).map((o) => o.by),
            ...(expr.filter ? [expr.filter] : []),
          ],
          group,
          columns,
        );
        return false;
      }
    }
    if (grouped.size && grouped.has(key(expr))) return false;
    if (expr.type !== 'ref') return true;
    if (expr.name === '*' || !refs.has(columnIndex(columns, expr))) {
      throw new CedarError(
        '42803',
        `column "${expr.name}" must appear in GROUP BY or be used in an aggregate function`,
      );
    }
    return true;
  });
}

function incrementalCalls(stmt: SelectFromStatement): ExprCall[] | undefined {
  if (stmt.for || stmt.from?.length !== 1 || stmt.from[0].type !== 'table') return;
  const calls: ExprCall[] = [];
  let eligible = true;
  visitExpressions([stmt.columns, stmt.having, stmt.orderBy, stmt.distinct], (expr) => {
    if (expr.type !== 'call') return;
    if (expr.over) eligible = false;
    if (!isAggregateFunction(expr.function.name)) return;
    const first = expr.args[0];
    if (
      !incremental.has(expr.function.name) ||
      expr.args.length !== 1 ||
      expr.distinct === 'distinct' ||
      expr.orderBy ||
      expr.withinGroup ||
      (first.type === 'ref' && first.name === '*' && expr.function.name !== 'count')
    )
      eligible = false;
    calls.push(expr);
  });
  return eligible && calls.length ? calls : undefined;
}

function groupRows(data: Relation, group: Expr[], ctx: Context): Scope[] {
  const { columns, values } = data;
  ctx.plan.push(group.length ? 'Hash Aggregate' : 'Aggregate');
  if (ctx.describe) return [];
  if (!group.length) return [{ columns, row: values[0] ?? Array(columns.length).fill(null), group: values }];
  const groups = new Map<string, Scope>();
  for (const row of values) {
    const k = key(group.map((expr) => evaluate(expr, { columns, row }, ctx)));
    const current = groups.get(k);
    if (current) current.group!.push(row);
    else groups.set(k, { columns, row, group: [row] });
  }
  return [...groups.values()];
}

function checkPredicate(expr: Expr, columns: Column[], ctx: Context, clause: string) {
  const type = infer(expr, columns, ctx);
  if (!['boolean', 'unknown'].includes(type))
    throw new CedarError('42804', `${clause} requires a boolean expression`);
}

function query(stmt: SelectFromStatement, ctx: Context): Relation {
  const items = stmt.columns ?? [];
  if (!stmt.from?.length) {
    const functions = items.filter(
      (item) => item.expr.type === 'call' && ['generate_series', 'unnest'].includes(item.expr.function.name),
    );
    if (functions.length > 1) unsupported('multiple set-returning functions in the SELECT list');
    const fn = functions[0]?.expr;
    if (fn?.type === 'call') {
      const columns = items.map((c) =>
        c.expr === fn ? { ...c, expr: { type: 'ref' as const, name: fn.function.name } } : c,
      );
      return query({ ...stmt, from: [fn], columns }, ctx);
    }
  }
  const locks = stmt.for ? ({ name: '', ids: new Map<Row, number>() } satisfies Locks) : undefined;
  let { offset, limit } = limits(stmt.limit, ctx);
  let take = Infinity;
  // A simple projection can stop the scan as soon as the requested page is available.
  if (
    stmt.limit &&
    !locks &&
    !stmt.where &&
    !stmt.groupBy &&
    !stmt.having &&
    !stmt.orderBy &&
    !stmt.distinct
  ) {
    take = offset + limit;
    visitExpressions(items, (e) => {
      if (e.type === 'call' && (e.over || isAggregateFunction(e.function.name))) take = Infinity;
    });
  }
  const calls = incrementalCalls(stmt);
  const data = sources(stmt.from ?? [], stmt.where, ctx, locks, take, !!calls);
  const { columns } = data;
  if (stmt.where) {
    const where = stmt.where;
    if (isAggregate(where)) throw new CedarError('42803', 'aggregate functions are not allowed in WHERE');
    checkPredicate(where, columns, ctx, 'WHERE');
    if (!data.stream)
      data.values = data.values.filter((row) => evaluate(where, { columns, row }, ctx) === true);
    ctx.plan.push('Filter');
  }
  const projection = project(items, columns, ctx);
  const order = stmt.orderBy ?? [];
  const orderIndexes = order.map((o) => outputIndex(o.by, projection.columns));
  const distinct = stmt.distinct;
  const on = Array.isArray(distinct) ? distinct : [];
  const distinctIndices = on.map((expr) => outputIndex(expr, projection.columns));
  const extras = [
    ...order.flatMap((o, i) => (orderIndexes[i] < 0 ? [o.by] : [])),
    ...on.filter((_, i) => distinctIndices[i] < 0),
  ];
  const expressions = [...items.map((c) => c.expr), ...extras];
  for (const extra of extras) infer(extra, columns, ctx);
  const group = (stmt.groupBy ?? []).map((expr) => grouping(expr, items, columns));
  for (const expr of group) {
    if (isAggregate(expr)) throw new CedarError('42803', 'aggregate functions are not allowed in GROUP BY');
    infer(expr, columns, ctx);
  }
  const grouped = group.length > 0 || !!stmt.having || expressions.some(isAggregate);
  if (grouped) validateGrouping(stmt.having ? [...expressions, stmt.having] : expressions, group, columns);
  if (stmt.having) checkPredicate(stmt.having, columns, ctx, 'HAVING');
  let scopes: Scope[] =
    data.stream && calls
      ? streamGroups(columns, data.stream, calls, group, stmt.where, ctx)
      : grouped
        ? groupRows(data, group, ctx)
        : data.values.map((row) => ({ columns, row }));
  if (stmt.having) {
    const having = stmt.having;
    scopes = scopes.filter((scope) => evaluate(having, scope, ctx) === true);
    ctx.plan.push('Having');
  }
  const hasWindows = computeWindows(expressions, scopes, ctx);
  const deduplicate = distinct === 'distinct' || on.length > 0;
  if (locks && (deduplicate || grouped || hasWindows))
    unsupported('locking aggregate, distinct or window results');
  if (!order.length && !deduplicate && !locks) {
    if (stmt.limit) ctx.plan.push('Limit');
    ctx.plan.push('Project');
    const page = offset === 0 && limit >= scopes.length ? scopes : scopes.slice(offset, offset + limit);
    return { columns: projection.columns, values: page.map(projection.read) };
  }
  const records = scopes.map((scope) => {
    const row = projection.read(scope);
    const resolve = (index: number, expr: Expr) => (index < 0 ? evaluate(expr, scope, ctx) : row[index]);
    const sort = order.map((o, i) => resolve(orderIndexes[i], o.by));
    const partition = on.length ? on.map((e, i) => resolve(distinctIndices[i], e)) : row;
    return { row, sort, partition, id: locks?.ids.get(scope.row) };
  });
  if (order.length) {
    records.sort((a, b) => compareKeys(a.sort, b.sort, order));
    ctx.plan.push('Sort');
  }
  if (deduplicate) ctx.plan.push('Unique');
  if (locks) ctx.plan.push('Lock Rows');
  if (stmt.limit) ctx.plan.push('Limit');
  const seen = new Set<string>();
  const values: Row[] = [];
  for (const record of records) {
    if (!limit) break;
    if (deduplicate) {
      const k = key(record.partition);
      if (seen.has(k)) continue;
      seen.add(k);
    }
    if (locks && !ctx.tx.lock(locks.name, record.id!, stmt.skip?.type === 'skip locked')) continue;
    if (offset > 0) {
      offset--;
      continue;
    }
    values.push(record.row);
    limit--;
  }
  ctx.plan.push('Project');
  return { columns: projection.columns, values };
}

export function select(stmt: SelectStatement, ctx: Context): Relation {
  switch (stmt.type) {
    case 'values':
      return valuesOf(stmt.values, ctx);
    case 'union':
    case 'union all':
      return union(stmt, ctx);
    case 'with recursive':
      return recursive(stmt, { ...ctx, ctes: new Map(ctx.ctes) });
    case 'with': {
      const nested = { ...ctx, ctes: new Map(ctx.ctes) };
      const names = new Set<string>();
      for (const binding of stmt.bind) {
        const { name, columns } = binding.alias as TableAliasName;
        if (names.has(name))
          throw new CedarError('42712', `WITH query name "${name}" specified more than once`);
        names.add(name);
        nested.ctes.set(name, alias(cte(binding.statement, nested), name, columns));
      }
      return cte(stmt.in, nested);
    }
    case 'select':
      return query(stmt, ctx);
  }
}
