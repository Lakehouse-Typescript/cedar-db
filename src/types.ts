import type { Expr, ExprCall, QName } from 'pgsql-ast-parser';
import type { Transaction } from './storage.js';

export class CedarError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'CedarError';
  }
}

export type Row = unknown[];
export interface Column {
  name: string;
  type: string;
  table?: string;
  qualifiedOnly?: boolean;
  unqualifiedOnly?: boolean;
}
export interface Relation {
  columns: Column[];
  values: Row[];
}
export interface QueryResult<T = Record<string, unknown>> extends Relation {
  rows: T[];
  command: string;
  rowCount: number;
}
export interface Description {
  columns: Column[];
  parameterTypes: string[];
}
export interface ColumnDef extends Column {
  nullable: boolean;
  serial?: boolean;
  always?: boolean;
  default?: Expr;
  config?: number[];
}
export interface IndexDef {
  name: string;
  columns: string[];
  unique: boolean;
  primary?: boolean;
  constraint?: boolean;
}
export interface ForeignKey {
  columns: string[];
  table: string;
  references: string[];
}
export interface TableDef {
  name: string;
  columns: ColumnDef[];
  indexes: IndexDef[];
  checks: Expr[];
  foreignKeys: ForeignKey[];
}
export interface Scope {
  columns: Column[];
  row: Row;
  group?: Row[];
  windows?: Map<ExprCall, unknown>;
  aggregates?: Map<ExprCall, unknown>;
}
export interface Context {
  tx: Transaction;
  params: readonly unknown[];
  parameterTypes: string[];
  expressionTypes: WeakMap<Expr, string>;
  coercions: WeakMap<Expr, string>;
  bound: WeakMap<Expr, unknown>;
  describe: boolean;
  inTry?: boolean;
  plan: string[];
  ctes: Map<string, Relation>;
  outer?: Scope;
  now: string;
}
export function nameOf(name: QName): string {
  if (name.schema && name.schema !== 'public')
    throw new CedarError('3F000', `schema "${name.schema}" does not exist`);
  return name.name;
}
export function unsupported(what: string): never {
  throw new CedarError('0A000', `Unsupported SQL feature: ${what}`);
}
