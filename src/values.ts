import type { DataTypeDef } from 'pgsql-ast-parser';
import { parse as parseArrayLiteral } from 'postgres-array';
import { CedarError } from './types.js';
import { timestampISO } from './timestamp.js';

const aliases = new Map(
  Object.entries({
    int: 'integer',
    int2: 'smallint',
    int4: 'integer',
    int8: 'bigint',
    serial: 'integer',
    bigserial: 'bigint',
    smallserial: 'smallint',
    float: 'double precision',
    double: 'double precision',
    float8: 'double precision',
    float4: 'real',
    decimal: 'numeric',
    bool: 'boolean',
    varchar: 'text',
    'character varying': 'text',
    char: 'text',
    character: 'text',
    'timestamp with time zone': 'timestamptz',
    'timestamp without time zone': 'timestamp',
  }),
);
const types = new Set([
  'smallint',
  'integer',
  'bigint',
  'numeric',
  'double precision',
  'real',
  'text',
  'boolean',
  'uuid',
  'date',
  'timestamp',
  'timestamptz',
  'json',
  'jsonb',
  'vector',
  'interval',
]);
export function typeName(def: DataTypeDef): string {
  if (def.kind === 'array') return typeName(def.arrayOf) + '[]';
  const name = aliases.get(def.name) ?? def.name;
  if (!types.has(name)) throw new CedarError('42704', `type "${def.name}" does not exist`);
  if (
    def.config &&
    !(
      (['text', 'vector'].includes(name) && def.config.length === 1 && def.config[0] > 0) ||
      (name === 'numeric' &&
        def.config[0] > 0 &&
        def.config.length <= 2 &&
        (def.config[1] ?? 0) <= def.config[0]) ||
      (['timestamp', 'timestamptz'].includes(name) && def.config.length === 1 && def.config[0] <= 6)
    )
  )
    throw new CedarError('22023', `invalid type modifier for ${name}`);
  return name;
}
export function valueType(v: unknown): string {
  if (v == null) return 'unknown';
  if (typeof v === 'number')
    return Number.isInteger(v) && v >= -2147483648 && v <= 2147483647 ? 'integer' : 'double precision';
  if (typeof v === 'bigint') return 'bigint';
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'string') return 'text';
  if (v instanceof Date) return 'timestamptz';
  if (Array.isArray(v)) return valueType(v.find((x) => x != null)) + '[]';
  return 'jsonb';
}
export function key(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(key).join(',') + ']';
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return (
      '{' +
      Object.keys(record)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + key(record[k]))
        .join(',') +
      '}'
    );
  }
  return typeof value === 'bigint' ? String(value) : (JSON.stringify(value) ?? 'null');
}
export function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a == null || b == null) return a == null ? 1 : -1;
  if (typeof a === 'object' || typeof b === 'object') return compare(key(a), key(b));
  if (
    typeof a !== typeof b &&
    !(['number', 'bigint'].includes(typeof a) && ['number', 'bigint'].includes(typeof b))
  ) {
    throw new CedarError('42883', 'cannot compare ' + valueType(a) + ' and ' + valueType(b));
  }
  return a < b ? -1 : a > b ? 1 : 0;
}
export function invalid(type: string, value: unknown): never {
  throw new CedarError('22P02', `invalid input syntax for type ${type}: "${String(value)}"`);
}
function outOfRange(type: string): never {
  throw new CedarError('22003', `${type} out of range`);
}
export function finite(n: number): number {
  if (!Number.isFinite(n)) outOfRange('number');
  return n;
}
const monthDays = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function time(value: unknown, type: string, precision = 6): string {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    if (type === 'date') return value.toISOString().slice(0, 10);
    if (precision >= 3) return timestampISO(value);
    value = value.toISOString();
  }
  const raw = String(value).trim();
  const m =
    /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i.exec(
      raw,
    );
  if (!m || Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 59) invalid(type, value);
  const year = Number(m[1]),
    month = Number(m[2]),
    day = Number(m[3]);
  const leap = month === 2 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  if (month < 1 || month > 12 || day < 1 || day > (leap ? 29 : monthDays[month])) invalid(type, value);
  const date = raw.slice(0, 10);
  if (type === 'date') return date;
  let seconds = date + 'T' + (m[4] ?? '00') + ':' + (m[5] ?? '00') + ':' + (m[6] ?? '00');
  const zone = m[8];
  if (zone && !/^(Z|[+-]00(?::?00)?)$/i.test(zone)) {
    const offset = Date.parse(seconds + (zone.length === 3 ? zone + ':00' : zone));
    if (!Number.isFinite(offset)) invalid(type, value);
    seconds = timestampISO(new Date(offset)).slice(0, 19);
  }
  const fraction = m[7] ?? '';
  let micros = Number(fraction.slice(0, 6).padEnd(6, '0'));
  if (fraction.length > 6) {
    const next = Number(fraction[6]);
    if (next > 5 || (next === 5 && (micros % 2 || /[1-9]/.test(fraction.slice(7))))) micros++;
  }
  if (precision < 6) {
    const step = 10 ** (6 - precision);
    // PostgreSQL rounds ties away from its 2000-01-01 epoch.
    micros = Math.floor((micros + step / 2 - (seconds < '2000' ? 1 : 0)) / step) * step;
  }
  if (micros === 1_000_000) return timestampISO(new Date(Date.parse(seconds + 'Z') + 1000));
  return seconds + '.' + String(micros).padStart(6, '0') + 'Z';
}
export function vector(value: unknown, size?: number): number[] {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      invalid('vector', value);
    }
  }
  if (
    !Array.isArray(value) ||
    !value.length ||
    !value.every((x) => typeof x === 'number' && Number.isFinite(Math.fround(x)))
  )
    invalid('vector', value);
  if (size != null && value.length !== size)
    throw new CedarError('22000', `expected ${size} dimensions, found ${value.length}`);
  return value.map(Math.fround);
}
export function cast(value: unknown, type: string, config?: number[]): unknown {
  if (value == null) return null;
  if (type === 'unknown') return value;
  if (type.endsWith('[]')) {
    if (typeof value === 'string') {
      try {
        value = value.startsWith('{') ? parseArrayLiteral(value) : JSON.parse(value);
      } catch {
        invalid(type, value);
      }
    }
    if (!Array.isArray(value)) invalid(type, value);
    return value.map((x) => cast(x, type.slice(0, -2)));
  }
  const raw = () => String(value).trim();
  switch (type) {
    case 'integer':
    case 'smallint':
    case 'bigint': {
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) outOfRange(type);
        value = Math.sign(value) * Math.round(Math.abs(value));
        if (!Number.isSafeInteger(value)) outOfRange(type);
      } else if (typeof value === 'boolean') value = Number(value);
      else if (typeof value !== 'bigint' && (typeof value !== 'string' || !/^[+-]?\d+$/.test(raw())))
        invalid(type, value);
      const n = BigInt(value as string | number | bigint);
      const bits = type === 'bigint' ? 64 : type === 'integer' ? 32 : 16;
      if (BigInt.asIntN(bits, n) !== n) outOfRange(type);
      return bits === 64 ? n : Number(n);
    }
    case 'real':
    case 'double precision':
    case 'numeric': {
      if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw())) invalid(type, value);
      let n = finite(Number(value));
      if (type === 'real') return finite(Math.fround(n));
      if (config && type === 'numeric') {
        const [precision, scale = 0] = config;
        n = Number(n.toFixed(Math.min(scale, 100)));
        if (Math.abs(n) >= 10 ** (precision - scale)) outOfRange(type);
      }
      return n;
    }
    case 'text': {
      const s = typeof value === 'object' ? JSON.stringify(value) : String(value);
      if (config && Array.from(s).length > config[0])
        throw new CedarError('22001', `value too long for type varchar(${config[0]})`);
      return s;
    }
    case 'boolean':
      if (/^(t|true|yes|on|1)$/i.test(raw())) return true;
      if (/^(f|false|no|off|0)$/i.test(raw())) return false;
      return invalid(type, value);
    case 'timestamp':
    case 'timestamptz':
    case 'date':
      return time(value, type, config?.[0]);
    case 'uuid':
      if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(raw())) invalid(type, value);
      return raw().toLowerCase();
    case 'json':
    case 'jsonb':
      try {
        return JSON.parse(typeof value === 'string' ? value : JSON.stringify(value));
      } catch {
        return invalid(type, value);
      }
    case 'vector':
      return vector(value, config?.[0]);
    case 'interval': {
      const m = /^([+-]?\d+(?:\.\d+)?)\s*(days?|hours?|minutes?|seconds?|milliseconds?|microseconds?)$/i.exec(
        raw(),
      );
      if (!m) invalid(type, value);
      return raw();
    }
    default:
      throw new CedarError('42704', `type "${type}" does not exist`);
  }
}
