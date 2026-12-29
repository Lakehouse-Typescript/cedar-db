import type { Expr, ExprRef, SelectedColumn, SelectStatement } from 'pgsql-ast-parser';
import { CedarError, type Column, type Context, type Row, type Scope, unsupported } from './types.js';
import { cast, compare, finite, typeName, valueType } from './values.js';
import { aggregate, datePart, functionType, isAggregateFunction, scalar, validateCall } from './functions.js';
import { displayTimestamp, fromMicros, timestampType, toMicros } from './timestamp.js';
import { columnIndex } from './joins.js';
import { select } from './select.js';
import { isSelect } from './parser.js';
import { visitExpressions } from './windows.js';
export { isAggregateFunction, compare };

export function isAggregate(expr: Expr): boolean {
  let result = false;
  visitExpressions(expr, (e) => {
    if (e.type === 'call' && !e.over && isAggregateFunction(e.function.name)) result = true;
  });
  return result;
}
function resolve(ref: ExprRef, columns: Column[], ctx: Context) {
  const i = columnIndex(columns, ref);
  if (i !== -1) return { i, column: columns[i], outer: false };
  if (ctx.outer) {
    const j = columnIndex(ctx.outer.columns, ref);
    if (j !== -1) return { i: j, column: ctx.outer.columns[j], outer: true };
  }
  throw new CedarError(
    '42703',
    'column "' + (ref.table ? ref.table.name + '.' : '') + ref.name + '" does not exist',
  );
}

export function hint(expr: Expr, expected: string, ctx: Context) {
  if (expr.type !== 'parameter' || expected === 'unknown') return;
  const i = Number(expr.name.slice(1)) - 1;
  if (ctx.parameterTypes[i] === 'unknown') ctx.parameterTypes[i] = expected;
}
function coerce(expr: Expr, expected: string, ctx: Context) {
  if (expected === 'unknown' || (expr.type !== 'parameter' && expr.type !== 'string')) return;
  hint(expr, expected, ctx);
  ctx.coercions.set(expr, expected);
}
const mathOps = new Set(['+', '-', '*', '/', '%', '^']);
function numericType(a: string, b: string) {
  if (a === 'interval' || b === 'interval') return 'timestamp';
  if (a === 'unknown') return b;
  if (b === 'unknown') return a;
  for (const t of ['double precision', 'real', 'numeric', 'bigint']) if (a === t || b === t) return t;
  return 'integer';
}

export function infer(e: Expr, columns: Column[], ctx: Context): string {
  const type = inferType(e, columns, ctx);
  ctx.expressionTypes.set(e, type);
  return type;
}
function inferType(e: Expr, columns: Column[], ctx: Context): string {
  const sub = (x: Expr) => infer(x, columns, ctx);
  switch (e.type) {
    case 'ref':
      return e.name === '*' ? 'unknown' : resolve(e, columns, ctx).column.type;
    case 'parameter': {
      const i = Number(e.name.slice(1)) - 1;
      return ctx.parameterTypes[i] !== 'unknown' ? ctx.parameterTypes[i] : valueType(ctx.params[i]);
    }
    case 'null':
    case 'default':
      return 'unknown';
    case 'integer':
      return typeof e.value === 'bigint' || e.value > 2147483647 || e.value < -2147483648
        ? 'bigint'
        : 'integer';
    case 'numeric':
      return 'numeric';
    case 'boolean':
    case 'string':
      return e.type === 'string' ? 'text' : 'boolean';
    case 'constant':
      return typeName(e.dataType);
    case 'cast': {
      const t = typeName(e.to);
      hint(e.operand, t, ctx);
      sub(e.operand);
      return t;
    }
    case 'keyword':
      return e.keyword === 'current_date' ? 'date' : e.keyword.includes('timestamp') ? 'timestamptz' : 'text';
    case 'binary': {
      const a = sub(e.left);
      if (e.right.type === 'call' && ['any', 'all'].includes(e.right.function.name)) {
        if (e.right.args.length !== 1 || !['=', '!=', '<', '<=', '>', '>='].includes(e.op))
          unsupported('quantified comparison');
        const input = e.right.args[0];
        if (!isQuery(input) && a !== 'unknown') coerce(input, a + '[]', ctx);
        sub(input);
        return 'boolean';
      }
      const b = sub(e.right);
      if (e.op === 'IN' || e.op === 'NOT IN') {
        if (e.right.type === 'list') e.right.expressions.forEach((x) => coerce(x, a, ctx));
        else coerce(e.right, a, ctx);
      } else if (e.op === 'AND' || e.op === 'OR') {
        const valid = (expr: Expr, t: string) =>
          t === 'boolean' || t === 'unknown' || expr.type === 'string' || expr.type === 'parameter';
        if (!valid(e.left, a) || !valid(e.right, b))
          throw new CedarError('42804', e.op + ' requires boolean arguments');
        coerce(e.left, 'boolean', ctx);
        coerce(e.right, 'boolean', ctx);
      } else if (e.op !== '||' && e.op !== '?') {
        if (e.right.type !== 'parameter' && e.right.type !== 'string') coerce(e.left, b, ctx);
        if (e.left.type !== 'parameter' && e.left.type !== 'string') coerce(e.right, a, ctx);
      }
      if (mathOps.has(e.op))
        return numericType(
          e.left.type === 'parameter' ? sub(e.left) : a,
          e.right.type === 'parameter' ? sub(e.right) : b,
        );
      if (e.op === '||') return a.endsWith('[]') ? a : 'text';
      return 'boolean';
    }
    case 'ternary': {
      const t = sub(e.value);
      sub(e.lo);
      sub(e.hi);
      coerce(e.lo, t, ctx);
      coerce(e.hi, t, ctx);
      return 'boolean';
    }
    case 'unary': {
      const t = sub(e.operand);
      return e.op === '-' || e.op === '+' ? t : 'boolean';
    }
    case 'member':
      sub(e.operand);
      return e.op === '->>' ? 'text' : 'jsonb';
    case 'array':
    case 'list':
      return (e.expressions.map(sub).find((t) => t !== 'unknown') ?? 'unknown') + '[]';
    case 'arrayIndex':
      sub(e.index);
      return sub(e.array).replace(/\[\]$/, '');
    case 'array select':
      return sub(e.select) + '[]';
    case 'call': {
      const name = e.function.name;
      validateCall(e);
      if (e.filter && !['boolean', 'unknown'].includes(sub(e.filter)))
        throw new CedarError('42804', 'FILTER requires a boolean expression');
      e.orderBy?.forEach((o) => sub(o.by));
      e.over?.partitionBy?.forEach(sub);
      e.over?.orderBy?.forEach((o) => sub(o.by));
      if (name === 'exists' && e.args[0] && isQuery(e.args[0])) {
        select(e.args[0], { ...ctx, describe: true, outer: { columns, row: [] } });
        return 'boolean';
      }
      const args = e.args.map(sub);
      if (e.withinGroup) args.unshift(sub(e.withinGroup.by));
      return functionType(name, args);
    }
    case 'case': {
      if (e.value) sub(e.value);
      const types = e.whens.map((w) => {
        sub(w.when);
        return sub(w.value);
      });
      if (e.else) types.push(sub(e.else));
      return types.find((t) => t !== 'unknown') ?? 'unknown';
    }
    case 'extract':
      sub(e.from);
      return 'double precision';
    case 'substring':
      sub(e.value);
      if (e.from) sub(e.from);
      if (e.for) sub(e.for);
      return 'text';
    case 'select':
    case 'union':
    case 'union all':
    case 'with':
    case 'with recursive':
    case 'values': {
      const result = select(e, { ...ctx, describe: true, outer: { columns, row: [] } });
      if (result.columns.length !== 1) throw new CedarError('42601', 'subquery must return one column');
      return result.columns[0].type;
    }
    default:
      return unsupported(e.type);
  }
}

function isQuery(e: Expr): e is SelectStatement {
  return isSelect(e);
}
function label(e: Expr): string {
  switch (e.type) {
    case 'ref':
      return e.name;
    case 'call':
      return e.function.name;
    case 'keyword':
      return e.keyword;
    case 'cast':
      return e.operand.type === 'ref' || e.operand.type === 'call' ? label(e.operand) : typeName(e.to);
    case 'case':
    case 'substring':
    case 'extract':
      return e.type;
    default:
      return '?column?';
  }
}
export function project(items: SelectedColumn[], columns: Column[], ctx: Context) {
  const output: Column[] = [],
    reads: ((s: Scope) => unknown)[] = [];
  for (const { expr, alias } of items) {
    if (expr.type === 'ref' && expr.name === '*') {
      const before = output.length;
      const table = expr.table?.name;
      columns.forEach((c, i) => {
        if (table ? c.table !== table || c.unqualifiedOnly : c.qualifiedOnly) return;
        output.push({ name: c.name, type: c.type });
        reads.push((s) => s.row[i]);
      });
      if (output.length === before)
        throw new CedarError('42P01', 'no relation for ' + (table ? table + '.*' : '*'));
    } else {
      output.push({ name: alias?.name ?? label(expr), type: infer(expr, columns, ctx) });
      reads.push((s) => evaluate(expr, s, ctx));
    }
  }
  return { columns: output, read: (s: Scope): Row => reads.map((read) => read(s)) };
}

function like(value: string, pattern: string, fold: boolean) {
  // A single wildcard backtrack point keeps a run of '%' from exploding.
  const chars = Array.from(fold ? value.toLowerCase() : value),
    p = Array.from(fold ? pattern.toLowerCase() : pattern);
  let i = 0,
    j = 0,
    wild = -1,
    mark = 0;
  while (i < chars.length) {
    if (p[j] === '%') {
      wild = ++j;
      mark = i;
    } else if (p[j] === '\\' && p[j + 1] === chars[i]) {
      j += 2;
      i++;
    } else if (p[j] === '_' || (p[j] !== '\\' && p[j] === chars[i])) {
      i++;
      j++;
    } else if (wild >= 0) {
      j = wild;
      i = ++mark;
    } else return false;
  }
  while (p[j] === '%') j++;
  return j === p.length;
}

function arithmetic(op: string, a: unknown, b: unknown, t: string) {
  if (t === 'timestamp' && (op === '+' || op === '-')) {
    const m = /^([+-]?[\d.]+)\s*(day|hour|minute|second|millisecond|microsecond)s?$/i.exec(String(b));
    const units: Record<string, number> = {
      day: 86_400_000_000,
      hour: 3_600_000_000,
      minute: 60_000_000,
      second: 1_000_000,
      millisecond: 1000,
      microsecond: 1,
    };
    if (!m) unsupported('timestamp arithmetic');
    const unit = units[m[2].toLowerCase()];
    const delta = m[1].includes('.')
      ? BigInt(Math.round(finite(Number(m[1]) * unit)))
      : BigInt(m[1]) * BigInt(unit);
    return fromMicros(toMicros(String(a)) + (op === '-' ? -delta : delta));
  }
  if ((op === '/' || op === '%') && Number(b) === 0) throw new CedarError('22012', 'division by zero');
  if (
    (t === 'bigint' || typeof a === 'bigint' || typeof b === 'bigint') &&
    !['real', 'numeric', 'double precision'].includes(t) &&
    op !== '^'
  ) {
    const x = BigInt(a as number),
      y = BigInt(b as number);
    return cast(
      op === '+' ? x + y : op === '-' ? x - y : op === '*' ? x * y : op === '/' ? x / y : x % y,
      'bigint',
    );
  }
  const x = Number(a),
    y = Number(b);
  const n = finite(
    op === '+'
      ? x + y
      : op === '-'
        ? x - y
        : op === '*'
          ? x * y
          : op === '/'
            ? x / y
            : op === '%'
              ? x % y
              : x ** y,
  );
  if (t === 'integer' && op !== '^') return cast(Math.trunc(n), 'integer');
  return n;
}
function contains(a: unknown, b: unknown): boolean {
  if (Array.isArray(a))
    return Array.isArray(b) ? b.every((x) => a.some((y) => contains(y, x))) : a.some((x) => contains(x, b));
  if (a && b && typeof a === 'object' && typeof b === 'object')
    return Object.entries(b).every(
      ([k, v]) => Object.hasOwn(a, k) && contains((a as Record<string, unknown>)[k], v),
    );
  return a === b;
}
function comparison(op: string, a: unknown, b: unknown): boolean {
  switch (op) {
    case '=':
      return compare(a, b) === 0;
    case '!=':
      return compare(a, b) !== 0;
    case '<':
      return compare(a, b) < 0;
    case '<=':
      return compare(a, b) <= 0;
    case '>':
      return compare(a, b) > 0;
    case '>=':
      return compare(a, b) >= 0;
    default:
      return unsupported('comparison ' + op);
  }
}
function binary(e: Extract<Expr, { type: 'binary' }>, s: Scope, ctx: Context): unknown {
  const op = e.op;
  const a = evaluate(e.left, s, ctx);
  if (op === 'AND' && a === false) return false;
  if (op === 'OR' && a === true) return true;
  if (op === 'IN' || op === 'NOT IN') {
    const values = isQuery(e.right)
      ? select(e.right, { ...ctx, outer: s, plan: [] }).values.map((r) => r[0])
      : e.right.type === 'list'
        ? e.right.expressions.map((x) => evaluate(x, s, ctx))
        : [evaluate(e.right, s, ctx)];
    const match = a != null && values.some((x) => x != null && compare(x, a) === 0);
    if (!match && values.length && (a == null || values.includes(null))) return null;
    return op === 'IN' ? match : !match;
  }
  if (e.right.type === 'call' && ['any', 'all'].includes(e.right.function.name)) {
    const arg = e.right.args[0];
    const values = isQuery(arg)
      ? select(arg, { ...ctx, outer: s, plan: [] }).values.map((r) => r[0])
      : evaluate(arg, s, ctx);
    if (values == null) return null;
    if (!Array.isArray(values)) throw new CedarError('42809', 'ANY or ALL requires an array');
    const any = e.right.function.name === 'any';
    let unknown = false;
    for (const v of values) {
      if (v == null || a == null) {
        unknown = true;
        continue;
      }
      const match = comparison(op, a, v);
      if (match === any) return any;
    }
    return unknown ? null : !any;
  }
  const b = evaluate(e.right, s, ctx);
  if (op === 'AND' && b === false) return false;
  if (op === 'OR' && b === true) return true;
  if (a == null || b == null) return null;
  if (op === 'AND' || op === 'OR') return op === 'AND' ? Boolean(a && b) : Boolean(a || b);
  if (mathOps.has(op)) return arithmetic(op, a, b, ctx.expressionTypes.get(e) ?? infer(e, s.columns, ctx));
  if (op === '||') return Array.isArray(a) ? a.concat(b) : String(a) + String(b);
  if (op.includes('LIKE')) return like(String(a), String(b), op.includes('ILIKE')) !== op.startsWith('NOT');
  switch (op) {
    case '@>':
      return contains(a, b);
    case '<@':
      return contains(b, a);
    case '?':
      return Array.isArray(a) ? a.includes(b) : a != null && Object.hasOwn(a, String(b));
    default:
      return comparison(op, a, b);
  }
}

export function evaluate(e: Expr, s: Scope, ctx: Context): unknown {
  const read = (x: Expr) => evaluate(x, s, ctx);
  switch (e.type) {
    case 'ref': {
      const { i, outer } = resolve(e, s.columns, ctx);
      return (outer ? ctx.outer! : s).row[i] ?? null;
    }
    case 'parameter':
    case 'string': {
      const v = e.type === 'string' ? e.value : (ctx.params[Number(e.name.slice(1)) - 1] ?? null);
      const target = ctx.coercions.get(e);
      if (!target || (target === 'text' && typeof v === 'string')) return v;
      if (!ctx.bound.has(e)) ctx.bound.set(e, cast(v, target));
      return ctx.bound.get(e);
    }
    case 'integer':
      return typeof e.value === 'bigint' || e.value > 2147483647 || e.value < -2147483648
        ? cast(e.value, 'bigint')
        : e.value;
    case 'numeric':
      return finite(e.value);
    case 'boolean':
      return e.value;
    case 'null':
      return null;
    case 'constant':
      return cast(e.value, typeName(e.dataType));
    case 'keyword':
      if (e.keyword === 'current_date') return ctx.now.slice(0, 10);
      if (e.keyword.includes('timestamp')) return ctx.now;
      if (e.keyword.includes('time')) return ctx.now.slice(11);
      return e.keyword === 'current_schema' ? 'public' : 'cedar';
    case 'cast': {
      const target = typeName(e.to),
        config = e.to.kind ? undefined : e.to.config;
      let v = read(e.operand);
      if (target === 'text' && timestampType.test(ctx.expressionTypes.get(e.operand) ?? ''))
        v = displayTimestamp(v);
      if (target === 'text' && config && v != null && !ctx.inTry)
        return Array.from(String(cast(v, 'text')))
          .slice(0, config[0])
          .join('');
      return cast(v, target, config);
    }
    case 'binary':
      return binary(e, s, ctx);
    case 'unary': {
      const x = read(e.operand);
      switch (e.op) {
        case 'IS NULL':
          return x == null;
        case 'IS NOT NULL':
          return x != null;
        case 'IS TRUE':
          return x === true;
        case 'IS NOT TRUE':
          return x !== true;
        case 'IS FALSE':
          return x === false;
        case 'IS NOT FALSE':
          return x !== false;
        case 'NOT':
          return x == null ? null : !x;
        case '+':
          return x;
        case '-':
          return x == null ? null : typeof x === 'bigint' ? -x : -Number(x);
      }
      return unsupported('unary operator');
    }
    case 'ternary': {
      const x = read(e.value),
        lo = read(e.lo),
        hi = read(e.hi);
      if (x == null) return null;
      const outside = (lo != null && compare(x, lo) < 0) || (hi != null && compare(x, hi) > 0);
      if (!outside && (lo == null || hi == null)) return null;
      return e.op === 'BETWEEN' ? !outside : outside;
    }
    case 'member': {
      const obj = read(e.operand);
      if (!obj || typeof obj !== 'object') return null;
      const k = Array.isArray(obj) && Number(e.member) < 0 ? obj.length + Number(e.member) : e.member;
      if (!Object.hasOwn(obj, k)) return null;
      const v = (obj as Record<string, unknown>)[k];
      return e.op === '->>' && v != null ? (typeof v === 'string' ? v : JSON.stringify(v)) : v;
    }
    case 'arrayIndex': {
      const a = read(e.array);
      return Array.isArray(a) ? (a[Number(read(e.index)) - 1] ?? null) : null;
    }
    case 'array':
    case 'list':
      return e.expressions.map(read);
    case 'array select':
      return select(e.select, { ...ctx, outer: s, plan: [] }).values.map((r) => r[0]);
    case 'case': {
      const v = e.value ? read(e.value) : true;
      for (const w of e.whens) {
        const when = read(w.when);
        if (v != null && when != null && compare(v, when) === 0) return read(w.value);
      }
      return e.else ? read(e.else) : null;
    }
    case 'extract': {
      const x = read(e.from);
      return x == null ? null : datePart(e.field.name, x);
    }
    case 'substring':
      return scalar(
        'substring',
        [read(e.value), e.from ? read(e.from) : 1, ...(e.for ? [read(e.for)] : [])],
        ctx,
      );
    case 'call': {
      const fn = e.function.name;
      if (e.over) {
        if (!s.windows?.has(e)) throw new CedarError('42P20', 'window function is not allowed here');
        return s.windows.get(e);
      }
      if (s.aggregates?.has(e)) return s.aggregates.get(e);
      if (isAggregateFunction(fn)) return aggregate(e, s, ctx);
      if (fn === 'try') {
        try {
          return evaluate(e.args[0], s, { ...ctx, inTry: true });
        } catch (err) {
          if (
            err instanceof CedarError &&
            ['22P02', '22000', '22001', '22003', '22007', '22012'].includes(err.code)
          )
            return null;
          throw err;
        }
      }
      if (fn === 'coalesce') {
        for (const a of e.args) {
          const x = read(a);
          if (x != null) return x;
        }
        return null;
      }
      if (fn === 'exists' && isQuery(e.args[0]))
        return select(e.args[0], { ...ctx, outer: s, plan: [] }).values.length > 0;
      return scalar(fn, e.args.map(read), ctx);
    }
    case 'select':
    case 'union':
    case 'union all':
    case 'with':
    case 'with recursive':
    case 'values': {
      const { values } = select(e, { ...ctx, outer: s, plan: [] });
      if (values.length > 1)
        throw new CedarError('21000', 'more than one row returned by a subquery used as an expression');
      return values[0]?.[0] ?? null;
    }
    default:
      return unsupported(e.type);
  }
}
