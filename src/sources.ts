import type { Expr, ExprRef, From, FromCall, Name, QName } from 'pgsql-ast-parser';
import { evaluate, infer } from './expr.js';
import { conjuncts, join } from './joins.js';
import { select } from './select.js';
import {
  CedarError,
  nameOf,
  unsupported,
  type Context,
  type Relation,
  type Row,
  type Scope,
} from './types.js';
import { cast } from './values.js';

import type { StoredRow } from './table.js';

interface Input extends Relation {
  stream?: Iterable<StoredRow>;
}
export type Locks = { name: string; ids: Map<Row, number> };

function literal(expr: Expr): boolean {
  if (expr.type === 'cast') return literal(expr.operand);
  return ['integer', 'numeric', 'string', 'boolean', 'null', 'constant', 'parameter'].includes(expr.type);
}

interface Bound {
  expr: Expr;
  inclusive: boolean;
}
interface Bounds {
  lower?: Bound;
  upper?: Bound;
}

function constraints(where: Expr | null | undefined, alias: string) {
  const equal = new Map<string, Expr>();
  const ranges = new Map<string, Bounds>();
  const accepts = (ref: Expr): ref is ExprRef =>
    ref.type === 'ref' && (!ref.table || ref.table.name === alias);
  function add(name: string, side: keyof Bounds, expr: Expr, inclusive: boolean) {
    if (!literal(expr)) return;
    const bounds = ranges.get(name) ?? {};
    bounds[side] = { expr, inclusive };
    ranges.set(name, bounds);
  }
  for (const term of where ? conjuncts(where) : []) {
    if (term.type === 'ternary' && term.op === 'BETWEEN' && accepts(term.value)) {
      add(term.value.name, 'lower', term.lo, true);
      add(term.value.name, 'upper', term.hi, true);
    }
    if (term.type !== 'binary') continue;
    const reversed = term.right.type === 'ref';
    const [ref, value] = reversed ? [term.right, term.left] : [term.left, term.right];
    if (!accepts(ref) || !literal(value)) continue;
    if (term.op === '=') equal.set(ref.name, value);
    else if (['>', '>=', '<', '<='].includes(term.op)) {
      const lower = reversed ? term.op.startsWith('<') : term.op.startsWith('>');
      add(ref.name, lower ? 'lower' : 'upper', value, term.op.endsWith('='));
    }
  }
  return { equal, ranges };
}

export function scan(
  name: string,
  alias: string,
  where: Expr | null | undefined,
  ctx: Context,
): Iterable<StoredRow> {
  const table = ctx.tx.table(name);
  const { equal, ranges } = constraints(where, alias);
  let columns: string[] = [];
  let indexName = '';
  let rangeColumn: string | undefined;
  // Prefer the longest equality prefix, then a bound on its next column.
  // The caller rechecks the complete predicate, including any residual terms.
  for (const index of table.indexes) {
    const prefix: string[] = [];
    for (const c of index.columns) {
      if (!equal.has(c)) break;
      prefix.push(c);
    }
    const next = index.columns[prefix.length];
    const bounded = ranges.has(next);
    if (prefix.length > columns.length || (prefix.length === columns.length && bounded && !rangeColumn)) {
      columns = prefix;
      indexName = index.name;
      rangeColumn = bounded ? next : undefined;
    }
  }
  if (columns.length || rangeColumn) {
    const plan = `Index ${rangeColumn ? 'Range ' : ''}Scan using ${indexName} on ${name}`;
    if (ctx.describe) {
      ctx.plan.push(plan);
      return [];
    }
    function read(column: string, expr: Expr) {
      const v = evaluate(expr, { columns: [], row: [] }, ctx);
      const col = table.columns.find((def) => def.name === column)!;
      return typeof v === 'string' ? cast(v, col.type) : v;
    }
    const values = columns.map((c) => read(c, equal.get(c)!));
    let found: Iterable<StoredRow> | undefined;
    if (rangeColumn) {
      const column = rangeColumn;
      const { lower, upper } = ranges.get(column)!;
      const bound = (b?: Bound) => b && { value: read(column, b.expr), inclusive: b.inclusive };
      found = ctx.tx.range(name, columns, values, column, { lower: bound(lower), upper: bound(upper) });
    } else found = ctx.tx.lookup(name, columns, values);
    if (found !== undefined) {
      ctx.plan.push(plan);
      return found;
    }
  }
  ctx.plan.push(`Seq Scan on ${name}`);
  return ctx.describe ? [] : ctx.tx.scan(name);
}

export function alias(data: Relation, table: string, names?: Name[] | null): Relation {
  if (names && names.length > data.columns.length)
    throw new CedarError('42P10', `too many column aliases for "${table}"`);
  return {
    columns: data.columns.map((c, i) => ({ name: names?.[i]?.name ?? c.name, type: c.type, table })),
    values: data.values,
  };
}

function catalog(q: QName, ctx: Context): Relation | undefined {
  const id = (q.schema ?? 'pg_catalog') + '.' + q.name;
  const definitions: Record<string, string[]> = {
    'information_schema.tables': ['table_catalog', 'table_schema', 'table_name', 'table_type'],
    'information_schema.columns': [
      'table_catalog',
      'table_schema',
      'table_name',
      'column_name',
      'ordinal_position',
      'is_nullable',
      'data_type',
    ],
    'pg_catalog.pg_tables': ['schemaname', 'tablename', 'tableowner', 'hasindexes'],
    'pg_catalog.pg_indexes': ['schemaname', 'tablename', 'indexname', 'indexdef'],
  };
  const names = definitions[id];
  if (!names) return;
  const columns = names.map((name) => ({
    name,
    type: name === 'ordinal_position' ? 'integer' : name === 'hasindexes' ? 'boolean' : 'text',
  }));
  const values: Row[] = [];
  ctx.plan.push(`Catalog Scan on ${id}`);
  if (!ctx.describe)
    for (const def of ctx.tx.tables()) {
      switch (id) {
        case 'information_schema.tables':
          values.push(['cedar', 'public', def.name, 'BASE TABLE']);
          break;
        case 'information_schema.columns':
          def.columns.forEach((c, i) =>
            values.push(['cedar', 'public', def.name, c.name, i + 1, c.nullable ? 'YES' : 'NO', c.type]),
          );
          break;
        case 'pg_catalog.pg_tables':
          values.push(['public', def.name, 'cedar', def.indexes.length > 0]);
          break;
        case 'pg_catalog.pg_indexes':
          for (const index of def.indexes)
            values.push([
              'public',
              def.name,
              index.name,
              `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${index.name} ON public.${def.name} (${index.columns.join(', ')})`,
            ]);
      }
    }
  return { columns, values };
}

function tableFunction(from: FromCall, ctx: Context, maxRows: number): Relation {
  const name = from.function.name;
  const scope = ctx.outer ?? { columns: [], row: [] };
  const types = from.args.map((a) => infer(a, scope.columns, ctx));
  const args = ctx.describe ? [] : from.args.map((a) => evaluate(a, scope, ctx));
  const values: Row[] = [];
  const table = from.alias?.name ?? name;
  let type: string;
  ctx.plan.push(`Function Scan on ${name}`);
  if (name === 'generate_series' && (types.length === 2 || types.length === 3)) {
    type = types.includes('bigint') ? 'bigint' : 'integer';
    if (args.length && args.every((x) => x != null)) {
      const [start, stop, step = 1n] = args.map((x) => cast(x, 'bigint') as bigint);
      if (step === 0n) throw new CedarError('22023', 'step size cannot equal zero');
      for (let i = start; values.length < maxRows && (step > 0n ? i <= stop : i >= stop); i += step) {
        values.push([type === 'bigint' ? i : Number(i)]);
      }
    }
  } else if (name === 'unnest' && types.length === 1) {
    type = types[0].endsWith('[]') ? types[0].slice(0, -2) : 'unknown';
    if (args[0] != null) {
      if (!Array.isArray(args[0])) throw new CedarError('42804', 'unnest expects an array');
      for (const item of args[0]) {
        if (values.length >= maxRows) break;
        values.push([item]);
      }
    }
  } else throw new CedarError('42883', `unknown table function ${name}(${types.join(', ')})`);
  const columns = [{ name: table, type }];
  if (from.withOrdinality) {
    columns.push({ name: 'ordinality', type: 'bigint' });
    values.forEach((row, i) => row.push(i + 1));
  }
  return alias({ columns, values }, table, from.alias?.columns);
}

function source(
  from: From,
  ctx: Context,
  where?: Expr | null,
  locks?: Locks,
  maxRows = Infinity,
  stream = false,
): Input {
  if (from.type === 'statement') return alias(select(from.statement, ctx), from.alias, from.columnNames);
  if (from.type === 'call') return tableFunction(from, ctx, maxRows);
  const ref = from.name;
  const table = ref.alias ?? ref.name;
  const cte = !ref.schema && ctx.ctes.get(ref.name);
  const data = cte || catalog(ref, ctx);
  if (data) {
    if (locks) unsupported('locking a derived relation');
    if (cte) ctx.plan.push(`CTE Scan on ${ref.name}`);
    return alias(ctx.describe ? { ...data, values: [] } : data, table, ref.columnNames);
  }
  const name = nameOf(ref);
  const values: Row[] = [];
  if (locks) locks.name = name;
  const input: Input = alias({ columns: ctx.tx.table(name).columns, values }, table, ref.columnNames);
  const rows = scan(name, table, ref.columnNames?.length ? undefined : where, ctx);
  if (stream) return { ...input, stream: rows };
  for (const row of rows) {
    if (values.length >= maxRows) break;
    values.push(row.values);
    locks?.ids.set(row.values, row.id);
  }
  return input;
}

export function sources(
  from: From[],
  where: Expr | null | undefined,
  ctx: Context,
  locks?: Locks,
  maxRows = Infinity,
  stream = false,
): Input {
  if (locks && (from.length !== 1 || from[0].type !== 'table'))
    unsupported('locking multiple or derived relations');
  if (!from.length) return { columns: [], values: ctx.describe ? [] : [[]] };
  const names = new Set<string>();
  for (const input of from) {
    const name =
      input.type === 'table'
        ? (input.name.alias ?? input.name.name)
        : input.type === 'statement'
          ? input.alias
          : (input.alias?.name ?? input.function.name);
    if (names.has(name)) throw new CedarError('42712', `table name "${name}" specified more than once`);
    names.add(name);
  }
  let left = source(
    from[0],
    ctx,
    from.length === 1 ? where : undefined,
    locks,
    from.length === 1 ? maxRows : Infinity,
    from.length === 1 && stream,
  );
  for (const f of from.slice(1)) {
    const spec = f.join ?? { type: 'CROSS JOIN' };
    if (!f.lateral && f.type !== 'call') {
      left = join(left, source(f, ctx), spec, ctx);
      continue;
    }
    if (spec.type === 'FULL JOIN' || spec.type === 'RIGHT JOIN')
      unsupported('RIGHT or FULL JOIN with LATERAL');
    const lateral = (outer: Scope, describe: boolean, plan: string[]) =>
      source(f, { ...ctx, outer, describe, plan });
    const right = lateral({ columns: left.columns, row: [] }, true, ctx.plan);
    const result = join({ columns: left.columns, values: [] }, right, spec, ctx);
    for (const row of left.values) {
      const input = lateral({ columns: left.columns, row }, false, []);
      const slice = join({ columns: left.columns, values: [row] }, input, spec, { ...ctx, plan: [] });
      for (const output of slice.values) result.values.push(output);
    }
    left = result;
  }
  return left;
}
