import { CedarError, unsupported } from './types.js';
import { cast, compare, finite } from './values.js';
import { fromMicros, toMicros } from './timestamp.js';

export function like(value: string, pattern: string, fold: boolean) {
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

export function arithmetic(op: string, a: unknown, b: unknown, t: string) {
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
export function contains(a: unknown, b: unknown): boolean {
  if (Array.isArray(a))
    return Array.isArray(b) ? b.every((x) => a.some((y) => contains(y, x))) : a.some((x) => contains(x, b));
  if (a && b && typeof a === 'object' && typeof b === 'object')
    return Object.entries(b).every(
      ([k, v]) => Object.hasOwn(a, k) && contains((a as Record<string, unknown>)[k], v),
    );
  return a === b;
}
export function comparison(op: string, a: unknown, b: unknown): boolean {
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
