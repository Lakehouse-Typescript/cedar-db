import { Accumulator, incremental } from './aggregate.js';
import type { ExprCall } from 'pgsql-ast-parser';
import { CedarError, type Context, type Scope, unsupported } from './types.js';
import { cast, compare, finite, key, vector } from './values.js';
import { timestampISO, toMicros } from './timestamp.js';
import { evaluate } from './expr.js';
import { compareKeys } from './windows.js';

const aggregateNames = new Set([
  'count',
  'sum',
  'avg',
  'min',
  'max',
  'array_agg',
  'string_agg',
  'json_agg',
  'jsonb_agg',
  'bool_and',
  'bool_or',
  'every',
  'stddev',
  'stddev_pop',
  'stddev_samp',
  'variance',
  'var_samp',
  'var_pop',
  'percentile_cont',
  'percentile_disc',
]);
export const isAggregateFunction = (name: string) => aggregateNames.has(name);

export function aggregate(call: ExprCall, scope: Scope, ctx: Context): unknown {
  const name = call.function.name;
  if (!scope.group) throw new CedarError('42803', 'aggregate functions are not allowed here');
  const state = incremental.has(name) ? new Accumulator(name) : undefined;
  const order = call.withinGroup ? [call.withinGroup] : call.orderBy;
  const seen = call.distinct === 'distinct' ? new Set<string>() : undefined;
  const star = call.args[0]?.type === 'ref' && call.args[0].name === '*';
  if (star && name !== 'count') throw new CedarError('42883', name + '(*) is undefined');
  const ordered =
    order?.length || name === 'string_agg' || name.endsWith('_agg')
      ? ([] as { values: unknown[]; sort: unknown[] }[])
      : null;
  let n = 0,
    mean = 0,
    m2 = 0,
    result: unknown = null;
  const entry: Scope = { columns: scope.columns, row: [] };
  for (const row of scope.group) {
    entry.row = row;
    if (call.filter && evaluate(call.filter, entry, ctx) !== true) continue;
    const args =
      star || !call.args.length
        ? [1]
        : call.withinGroup
          ? [evaluate(call.withinGroup.by, entry, ctx)]
          : call.args.map((x) => evaluate(x, entry, ctx));
    const v = args[0];
    if (v == null && !['array_agg', 'json_agg', 'jsonb_agg'].includes(name)) continue;
    if (seen) {
      const k = key(args);
      if (seen.has(k)) continue;
      seen.add(k);
    }
    n++;
    if (ordered) ordered.push({ values: args, sort: order?.map((o) => evaluate(o.by, entry, ctx)) ?? [] });
    if (state) {
      state.add(v);
      continue;
    }
    switch (name) {
      case 'every':
      case 'bool_and':
        result = Boolean((result ?? true) && v);
        break;
      case 'bool_or':
        result = Boolean(result || v);
        break;
      case 'variance':
      case 'var_samp':
      case 'var_pop':
      case 'stddev':
      case 'stddev_pop':
      case 'stddev_samp': {
        const delta = Number(v) - mean;
        mean += delta / n;
        m2 += delta * (Number(v) - mean);
        break;
      }
    }
  }
  if (state) return state.result();
  if (!n) return null;
  if (name.startsWith('var') || name.startsWith('stddev')) {
    const denom = name.endsWith('_pop') ? n : n - 1;
    return denom === 0 ? null : name.startsWith('stddev') ? Math.sqrt(m2 / denom) : m2 / denom;
  }
  if (ordered) {
    if (order) ordered.sort((a, b) => compareKeys(a.sort, b.sort, order));
    if (name === 'string_agg')
      return ordered.map(({ values: [v, d] }, i) => (i ? String(d ?? '') : '') + String(v)).join('');
    if (name.endsWith('_agg')) return ordered.map((o) => o.values[0]);
    if (name.startsWith('percentile_')) {
      if (!call.withinGroup) throw new CedarError('42809', 'percentile requires WITHIN GROUP');
      const p = Number(evaluate(call.args[0], scope, ctx));
      if (!(p >= 0 && p <= 1)) throw new CedarError('22003', 'percentile must be between 0 and 1');
      if (name === 'percentile_disc') return ordered[Math.max(0, Math.ceil(p * n) - 1)].values[0];
      const pos = p * (n - 1),
        lo = Math.floor(pos);
      const a = Number(ordered[lo].values[0]),
        b = Number(ordered[Math.ceil(pos)].values[0]);
      return a + (b - a) * (pos - lo);
    }
  }
  return result;
}

export function datePart(part: string, value: unknown): number {
  const iso = String(cast(value, 'timestamp'));
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) throw new CedarError('22007', 'invalid date');
  switch (part.toLowerCase()) {
    case 'year':
      return d.getUTCFullYear();
    case 'quarter':
      return Math.floor(d.getUTCMonth() / 3) + 1;
    case 'month':
      return d.getUTCMonth() + 1;
    case 'day':
      return d.getUTCDate();
    case 'dow':
      return d.getUTCDay();
    case 'hour':
      return d.getUTCHours();
    case 'minute':
      return d.getUTCMinutes();
    case 'second':
      return Number(iso.slice(17, -1));
    case 'microseconds':
      return d.getUTCSeconds() * 1_000_000 + Number(iso.slice(20, -1));
    case 'epoch':
      return Number(toMicros(iso)) / 1_000_000;
    default:
      return unsupported('date field ' + part);
  }
}
function dateTrunc(part: string, value: unknown): string {
  const iso = String(cast(value, 'timestamp'));
  if (part.toLowerCase() === 'microseconds') return iso;
  const d = new Date(iso);
  if (part.toLowerCase() === 'milliseconds') return timestampISO(d);
  const level = ['year', 'quarter', 'month', 'day', 'hour', 'minute', 'second'].indexOf(part.toLowerCase());
  if (level < 0) unsupported('date_trunc field ' + part);
  if (level <= 2) d.setUTCDate(1);
  if (level === 0) d.setUTCMonth(0);
  if (level === 1) d.setUTCMonth(Math.floor(d.getUTCMonth() / 3) * 3);
  if (level <= 3) d.setUTCHours(0);
  if (level <= 4) d.setUTCMinutes(0);
  if (level <= 5) d.setUTCSeconds(0);
  d.setUTCMilliseconds(0);
  return timestampISO(d);
}
function distance(fn: string, left: unknown, right: unknown) {
  const a = vector(left),
    b = vector(right, a.length);
  let dot = 0,
    l2 = 0,
    l1 = 0,
    aa = 0,
    bb = 0;
  for (let i = 0; i < a.length; i++) {
    const delta = a[i] - b[i];
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
    l2 += delta * delta;
    l1 += Math.abs(delta);
  }
  switch (fn) {
    case 'inner_product':
      return dot;
    case 'negative_inner_product':
      return -dot;
    case 'cosine_distance':
      return !aa || !bb ? null : 1 - Math.max(-1, Math.min(1, dot / Math.sqrt(aa * bb)));
    case 'l1_distance':
      return l1;
    default:
      return Math.sqrt(l2);
  }
}

const returnTypes = new Map<string, string>();
for (const [type, names] of Object.entries({
  text: 'version current_database current_schema current_user lower upper concat concat_ws trim ltrim rtrim btrim replace left right substr substring string_agg json_typeof jsonb_typeof current_setting',
  integer: 'length char_length cardinality array_length vector_dims row_number rank dense_rank ntile',
  bigint: 'count',
  boolean: 'exists bool_or every bool_and is_distinct_from is_not_distinct_from',
  'double precision':
    'avg sqrt ln exp power date_part cosine_distance l2_distance l1_distance inner_product negative_inner_product vector_norm cume_dist percent_rank stddev stddev_pop stddev_samp var_pop var_samp variance percentile_cont',
  timestamp: 'date_trunc',
  timestamptz: 'now transaction_timestamp',
  json: 'json_agg json_build_object',
  jsonb: 'jsonb_agg jsonb_build_object',
  same: 'coalesce nullif greatest least try abs round ceil ceiling floor sign min max first_value last_value nth_value lag lead percentile_disc generate_series',
}))
  for (const fn of names.split(' ')) returnTypes.set(fn, type);

const arities = new Map<string, [number, number]>();
for (const [min, max, names] of [
  [0, 0, 'version current_database current_schema current_user transaction_timestamp now'],
  [0, Infinity, 'json_build_object jsonb_build_object'],
  [1, Infinity, 'concat concat_ws coalesce least greatest'],
  [1, 2, 'round'],
  [
    2,
    2,
    'is_distinct_from is_not_distinct_from nullif left right string_agg date_part date_trunc array_length power l1_distance l2_distance inner_product negative_inner_product cosine_distance',
  ],
  [2, 3, 'substr substring generate_series'],
  [3, 3, 'replace'],
] as const)
  for (const name of names.split(' ')) arities.set(name, [min, max]);

export function validateCall(call: ExprCall) {
  const name = call.function.name;
  const agg = isAggregateFunction(name);
  if (!agg && (call.filter || call.orderBy || call.distinct || call.withinGroup))
    throw new CedarError('42809', name + ' is not an aggregate function');
  if (!call.over || agg) {
    const [min, max] = arities.get(name) ?? [1, 1];
    if (
      call.args.length < min ||
      call.args.length > max ||
      (name !== 'count' && call.args.some((x) => x.type === 'ref' && x.name === '*'))
    )
      throw new CedarError('42883', 'invalid arguments for ' + name);
  }
  if (Boolean(call.withinGroup) !== ['percentile_cont', 'percentile_disc'].includes(name))
    throw new CedarError('42809', 'invalid WITHIN GROUP usage for ' + name);
}

export function functionType(fn: string, args: string[]): string {
  const first = args.find((a) => a !== 'unknown') ?? 'unknown';
  if (fn === 'array_agg') return first + '[]';
  if (fn === 'sum') return ['smallint', 'integer'].includes(first) ? 'bigint' : first;
  const t = returnTypes.get(fn);
  if (!t) throw new CedarError('42883', 'function ' + fn + ' does not exist');
  return t === 'same' ? first : t;
}
export function scalar(fn: string, args: unknown[], ctx: Context): unknown {
  const [a, b, c] = args;
  if (fn === 'is_distinct_from' || fn === 'is_not_distinct_from')
    return (compare(a, b) === 0) === (fn === 'is_not_distinct_from');
  if (fn === 'nullif') return compare(a, b) === 0 ? null : a;
  if (fn === 'greatest' || fn === 'least') {
    const values = args.filter((x) => x != null);
    return values.length
      ? values.reduce((x, y) => ((fn === 'least' ? compare(x, y) < 0 : compare(x, y) > 0) ? x : y))
      : null;
  }
  if (fn === 'concat') return args.join('');
  if (fn === 'concat_ws')
    return a == null
      ? null
      : args
          .slice(1)
          .filter((x) => x != null)
          .join(String(a));
  if (fn === 'json_build_object' || fn === 'jsonb_build_object') {
    if (args.length % 2) throw new CedarError('22023', 'keys and values must be paired');
    return Object.fromEntries(
      Array.from({ length: args.length / 2 }, (_, i) => [String(args[2 * i]), args[2 * i + 1]]),
    );
  }
  if (args.some((v) => v == null)) return null;
  switch (fn) {
    case 'version':
      return 'cedar-db 0.1.0';
    case 'current_database':
      return 'cedar';
    case 'current_schema':
      return 'public';
    case 'current_user':
      return 'cedar';
    case 'current_setting':
      return setting(String(a), ctx);
    case 'now':
    case 'transaction_timestamp':
      return ctx.now;
    case 'upper':
      return String(a).toUpperCase();
    case 'lower':
      return String(a).toLowerCase();
    case 'length':
    case 'char_length':
      return Array.from(String(a)).length;
    case 'trim':
    case 'btrim':
      return String(a).trim();
    case 'ltrim':
      return String(a).trimStart();
    case 'rtrim':
      return String(a).trimEnd();
    case 'replace':
      return String(a).replaceAll(String(b), () => String(c));
    case 'left':
      return String(a).slice(0, Number(b));
    case 'right':
      return Number(b) === 0 ? '' : String(a).slice(-Number(b));
    case 'substr':
    case 'substring':
      return String(a).slice(
        Math.max(0, Number(b) - 1),
        c === undefined ? undefined : Number(b) - 1 + Number(c),
      );
    case 'abs':
      return typeof a === 'bigint' ? (a < 0n ? -a : a) : Math.abs(Number(a));
    case 'round': {
      const p = 10 ** Number(b ?? 0);
      return (Math.sign(Number(a)) * Math.round(Math.abs(Number(a)) * p)) / p;
    }
    case 'ceil':
    case 'ceiling':
      return Math.ceil(Number(a));
    case 'floor':
      return Math.floor(Number(a));
    case 'sign':
      return Math.sign(Number(a));
    case 'sqrt':
    case 'ln': {
      if (Number(a) < 0 || (fn === 'ln' && !Number(a)))
        throw new CedarError('2201E', 'invalid argument for ' + fn);
      return fn === 'sqrt' ? Math.sqrt(Number(a)) : Math.log(Number(a));
    }
    case 'exp':
      return finite(Math.exp(Number(a)));
    case 'power':
      return finite(Number(a) ** Number(b));
    case 'date_trunc':
      return dateTrunc(String(a), b);
    case 'date_part':
      return datePart(String(a), b);
    case 'json_typeof':
    case 'jsonb_typeof':
      return Array.isArray(a) ? 'array' : typeof a;
    case 'array_length':
    case 'cardinality':
      return Array.isArray(a) && (b === undefined || b === 1) ? a.length : null;
    case 'vector_dims':
      return vector(a).length;
    case 'vector_norm':
      return Math.sqrt(vector(a).reduce((n, x) => n + x * x, 0));
    case 'l2_distance':
    case 'l1_distance':
    case 'cosine_distance':
    case 'inner_product':
    case 'negative_inner_product':
      return distance(fn, a, b);
    default:
      throw new CedarError('42883', 'function ' + fn + ' does not exist');
  }
}
export function setting(name: string, ctx: Context): string {
  switch (name.toLowerCase()) {
    case 'transaction_isolation':
    case 'default_transaction_isolation':
      return 'repeatable read';
    case 'transaction_read_only':
      return ctx.tx.readOnly ? 'on' : 'off';
    case 'server_version':
      return '16.0';
    case 'timezone':
      return 'UTC';
    case 'client_encoding':
    case 'server_encoding':
      return 'UTF8';
    case 'search_path':
      return 'public';
    case 'standard_conforming_strings':
      return 'on';
    default:
      throw new CedarError('42704', 'unrecognized configuration parameter "' + name + '"');
  }
}
