import { CedarError } from './types.js';

// Fixed-width UTC strings keep indexes and range comparisons in chronological order.
export function timestampISO(date: Date, tail = 0): string {
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 0 || date.getUTCFullYear() > 9999)
    throw new CedarError('22008', 'Date out of range');
  return date.toISOString().slice(0, -1) + String(tail).padStart(3, '0') + 'Z';
}

export function fromMicros(micros: bigint, epoch = 0): string {
  // BigInt division truncates toward zero. Keep a positive fractional part before the epoch.
  const tail = Number(((micros % 1000n) + 1000n) % 1000n);
  return timestampISO(new Date(epoch + Number((micros - BigInt(tail)) / 1000n)), tail);
}

export function toMicros(value: string, epoch = 0): bigint {
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) throw new CedarError('22007', 'invalid date');
  const tail = value.length === 27 ? Number(value.slice(23, 26)) : 0;
  return BigInt(millis - epoch) * 1000n + BigInt(tail);
}

// Keep millisecond-aligned values compatible with Date.toISOString() at the public boundary.
export function displayTimestamp(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(displayTimestamp);
  return typeof value === 'string' && value.length === 27 && value.endsWith('000Z')
    ? value.slice(0, 23) + 'Z'
    : value;
}

export function storedTimestamp(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(storedTimestamp);
  return typeof value === 'string' && value.length === 24 && value.endsWith('Z')
    ? value.slice(0, 23) + '000Z'
    : value;
}

export const timestampType = /^timestamp(?:tz)?(?:\[\])*$/;
