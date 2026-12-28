import type {
  ColumnConstraint,
  CreateTableStatement,
  DeleteStatement,
  Expr,
  InsertStatement,
  SetStatement,
  TableConstraint,
  UpdateStatement,
} from 'pgsql-ast-parser';
import { evaluate, hint, infer, isAggregate, project } from './expr.js';
import { scan, select } from './select.js';
import { positions, type StoredRow } from './table.js';
import {
  CedarError,
  nameOf,
  unsupported,
  type Column,
  type ColumnDef,
  type Context,
  type IndexDef,
  type Relation,
  type Row,
  type Scope,
  type TableDef,
} from './types.js';
import { cast, typeName } from './values.js';

const empty: Scope = { columns: [], row: [] };
export function definition(stmt: CreateTableStatement, ctx: Context): TableDef {
  if (stmt.temporary || stmt.unlogged || stmt.inherits)
    unsupported('temporary, unlogged or inherited tables');
  const name = nameOf(stmt.name);
  const table: TableDef = { name, columns: [], indexes: [], checks: [], foreignKeys: [] };
  function constraint(c: ColumnConstraint | TableConstraint, col?: ColumnDef) {
    switch (c.type) {
      case 'unique':
      case 'primary key': {
        const columns = col ? [col.name] : 'columns' in c ? c.columns.map((x) => x.name) : [];
        const primary = c.type === 'primary key';
        const index =
          c.constraintName?.name ?? (primary ? name + '_pkey' : name + '_' + columns.join('_') + '_key');
        table.indexes.push({ name: index, columns, unique: true, primary, constraint: true });
        break;
      }
      case 'not null':
        col!.nullable = false;
        break;
      case 'null':
        break;
      case 'default':
        if (col!.default || col!.serial)
          throw new CedarError('42601', 'multiple default values for column ' + col!.name);
        infer(c.default, [], ctx);
        col!.default = c.default;
        break;
      case 'add generated':
        if (c.expression || (c.sequence && Object.keys(c.sequence).length))
          unsupported('custom generated column');
        col!.serial = true;
        col!.nullable = false;
        col!.always = c.always === 'always';
        break;
      case 'check':
        table.checks.push(c.expr);
        break;
      case 'reference':
      case 'foreign key': {
        if (
          [c.onDelete, c.onUpdate].some((op) => op && op !== 'no action' && op !== 'restrict') ||
          (c.match && c.match !== 'simple')
        )
          unsupported('foreign key actions other than RESTRICT or NO ACTION');
        table.foreignKeys.push({
          table: nameOf(c.foreignTable),
          columns: c.type === 'reference' ? [col!.name] : c.localColumns.map((x) => x.name),
          references: c.foreignColumns?.map((x) => x.name) ?? [],
        });
        break;
      }
    }
  }
  for (const col of stmt.columns) {
    if (col.kind !== 'column' || col.collate) unsupported('LIKE or COLLATE in a table definition');
    const type = col.dataType;
    const serial = !type.kind && ['serial', 'bigserial', 'smallserial'].includes(type.name);
    const def: ColumnDef = {
      name: col.name.name,
      type: typeName(type),
      nullable: !serial,
      serial,
      config: type.kind ? undefined : type.config,
    };
    table.columns.push(def);
    for (const c of col.constraints ?? []) constraint(c, def);
  }
  for (const c of stmt.constraints ?? []) constraint(c);
  for (const idx of table.indexes)
    if (idx.primary) for (const i of positions(table, idx.columns)) table.columns[i].nullable = false;
  const columns = qualified(table, name);
  for (const check of table.checks) predicate(check, columns, ctx, 'CHECK');
  return table;
}

function qualified(table: TableDef, alias: string): Column[] {
  return table.columns.map(({ name, type }) => ({ name, type, table: alias }));
}
function predicate(e: Expr, columns: Column[], ctx: Context, clause = 'WHERE') {
  if (isAggregate(e)) throw new CedarError('42803', 'aggregate functions are not allowed in ' + clause);
  if (!['unknown', 'boolean'].includes(infer(e, columns, ctx)))
    throw new CedarError('42804', clause + ' requires a boolean expression');
}
function targets(table: TableDef, names: string[]) {
  if (new Set(names).size !== names.length) throw new CedarError('42701', 'column specified more than once');
  return positions(table, names);
}
function defaultFor(table: TableDef, c: ColumnDef, ctx: Context) {
  if (c.serial) return ctx.tx.nextSerial(table.name, c.name);
  return c.default ? evaluate(c.default, empty, ctx) : null;
}
function checks(table: TableDef, row: Row, ctx: Context) {
  if (!table.checks.length) return;
  const scope = { columns: qualified(table, table.name), row };
  for (const check of table.checks) {
    if (!ctx.expressionTypes.has(check)) predicate(check, scope.columns, ctx, 'CHECK');
    if (evaluate(check, scope, ctx) === false)
      throw new CedarError('23514', 'new row for relation "' + table.name + '" violates check constraint');
  }
}
function converted(value: unknown, c: ColumnDef, sourceType?: string) {
  if (typeof value === 'string' && sourceType === c.type && ['json', 'jsonb'].includes(c.type)) return value;
  return cast(value, c.type, c.config);
}
function assignment(table: TableDef, columns: Column[], sets: SetStatement[], ctx: Context) {
  const indexes = targets(
    table,
    sets.map((x) => x.column.name),
  );
  const types = sets.map(({ value }, i) => {
    const c = table.columns[indexes[i]];
    if (c.always && value.type !== 'default')
      throw new CedarError('428C9', 'identity column requires DEFAULT');
    hint(value, c.type, ctx);
    return infer(value, columns, ctx);
  });
  return (row: Row): Row => {
    const values = row.slice(0, table.columns.length);
    for (const [i, { value }] of sets.entries()) {
      const c = table.columns[indexes[i]];
      const raw =
        value.type === 'default' ? defaultFor(table, c, ctx) : evaluate(value, { columns, row }, ctx);
      values[indexes[i]] = converted(raw, c, value.type === 'parameter' ? undefined : types[i]);
    }
    checks(table, values, ctx);
    return values;
  };
}

function conflictTargets(table: TableDef, stmt: InsertStatement): IndexDef[] {
  if (!stmt.onConflict) return [];
  const unique = table.indexes.filter((i) => i.unique),
    target = stmt.onConflict.on;
  if (!target) {
    if (stmt.onConflict.do !== 'do nothing')
      throw new CedarError('42601', 'ON CONFLICT DO UPDATE needs a target');
    return unique;
  }
  const matches = unique.filter((idx) =>
    target.type === 'on constraint'
      ? idx.name === target.constraint.name
      : target.exprs.length === idx.columns.length &&
        idx.columns.every((c) => target.exprs.some((e) => e.type === 'ref' && e.name === c)),
  );
  if (!matches.length) throw new CedarError('42P10', 'no unique constraint matching ON CONFLICT');
  return matches;
}

const DEFAULT = Symbol('DEFAULT');
function rowMapper(table: TableDef, indexes: number[], ctx: Context, overriding?: 'user' | 'system') {
  const source = table.columns.map((_, i) => indexes.indexOf(i));
  return (input: readonly unknown[], types?: string[]) => {
    const row = table.columns.map((c, i) => {
      const j = source[i];
      const value = j < 0 || j >= input.length ? DEFAULT : input[j];
      if (c.always && value !== DEFAULT && !overriding)
        throw new CedarError(
          '428C9',
          'cannot insert an explicit value into identity column "' + c.name + '"',
        );
      const v =
        value === DEFAULT || (c.serial && overriding === 'user')
          ? cast(defaultFor(table, c, ctx), c.type, c.config)
          : converted(value, c, types?.[j]);
      if (!c.nullable && v == null)
        throw new CedarError('23502', 'null value in column "' + c.name + '" violates not-null constraint');
      return v;
    });
    checks(table, row, ctx);
    return row;
  };
}

export function copyRows(
  ctx: Context,
  name: string,
  names: readonly string[] | undefined,
  rows: Iterable<readonly unknown[]>,
): number {
  if (ctx.tx.readOnly) throw new CedarError('25006', 'current transaction is read-only');
  const table = ctx.tx.table(name);
  const indexes = targets(table, names ? [...names] : table.columns.map((c) => c.name));
  const materialize = rowMapper(table, indexes, ctx, 'system');
  let count = 0;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== indexes.length)
      throw new CedarError('22P04', 'wrong number of fields in COPY row ' + (count + 1));
    ctx.tx.insert(name, materialize(row));
    count++;
  }
  return count;
}

function insert(
  stmt: InsertStatement,
  table: TableDef,
  columns: Column[],
  ctx: Context,
  emit: (row: Row) => void,
) {
  const names = stmt.columns?.map((x) => x.name) ?? table.columns.map((c) => c.name);
  const indexes = targets(table, names);
  const source = stmt.insert;
  const materialize = rowMapper(table, indexes, ctx, stmt.overriding);
  const targetsByIndex = conflictTargets(table, stmt).map((idx) => ({
    idx,
    positions: positions(table, idx.columns),
  }));
  const conflict = stmt.onConflict;
  const combined = columns.concat(columns.map((c) => ({ ...c, table: 'excluded', qualifiedOnly: true })));
  const merge =
    conflict && conflict.do !== 'do nothing' ? assignment(table, combined, conflict.do.sets, ctx) : undefined;
  if (conflict?.where) predicate(conflict.where, combined, ctx);
  const affected = new Set<number>();
  function width(n: number) {
    if (n > indexes.length || (stmt.columns && n !== indexes.length))
      throw new CedarError('42601', 'INSERT column count does not match values');
  }
  function write(input: Row, types: string[]) {
    const row = materialize(input, types);
    let existing: StoredRow | undefined;
    for (const { idx, positions } of targetsByIndex) {
      const values = positions.map((i) => row[i]);
      if (values.some((x) => x == null)) continue;
      existing = ctx.tx.lookup(table.name, idx.columns, values)![Symbol.iterator]().next().value;
      if (existing) break;
    }
    if (!existing) {
      const id = ctx.tx.insert(table.name, row);
      if (merge) affected.add(id);
      emit(row);
    } else if (merge) {
      const joined = existing.values.concat(row);
      if (conflict?.where && evaluate(conflict.where, { columns: combined, row: joined }, ctx) !== true)
        return;
      if (affected.has(existing.id))
        throw new CedarError('21000', 'ON CONFLICT DO UPDATE cannot affect the same row twice');
      const next = merge(joined);
      ctx.tx.update(table.name, existing.id, next);
      affected.add(existing.id);
      emit(next);
    }
  }
  if (source.type === 'values') {
    for (const tuple of source.values) {
      width(tuple.length);
      if (tuple.length !== source.values[0].length)
        throw new CedarError('42601', 'VALUES lists must have equal length');
      const types = tuple.map((expr, i) => {
        hint(expr, table.columns[indexes[i]].type, ctx);
        const t = infer(expr, [], ctx);
        return expr.type === 'parameter' ? 'unknown' : t;
      });
      if (!ctx.describe)
        write(
          tuple.map((e) => (e.type === 'default' ? DEFAULT : evaluate(e, empty, ctx))),
          types,
        );
    }
  } else {
    const sourceRows = select(source, ctx);
    width(sourceRows.columns.length);
    const types = sourceRows.columns.map((c) => c.type);
    for (const values of sourceRows.values) write(values, types);
  }
}

export interface Outcome extends Relation {
  command: string;
  rowCount: number;
}
export function mutate(stmt: InsertStatement | UpdateStatement | DeleteStatement, ctx: Context): Outcome {
  const ref = stmt.type === 'insert' ? stmt.into : stmt.type === 'update' ? stmt.table : stmt.from;
  const table = ctx.tx.table(nameOf(ref)),
    alias = ref.alias ?? ref.name;
  const columns = qualified(table, alias);
  const projection = project(stmt.returning ?? [], columns, ctx);
  const result: Outcome = {
    command: stmt.type.toUpperCase(),
    rowCount: 0,
    columns: projection.columns,
    values: [],
  };
  const emit = (row: Row) => {
    result.rowCount++;
    if (projection.columns.length) result.values.push(projection.read({ columns, row }));
  };
  if (stmt.type === 'insert') insert(stmt, table, columns, ctx, emit);
  else {
    if (stmt.type === 'update' && stmt.from) unsupported('UPDATE FROM');
    const set = stmt.type === 'update' ? assignment(table, columns, stmt.sets, ctx) : null;
    if (stmt.where) predicate(stmt.where, columns, ctx);
    for (const { id, values: row } of scan(table.name, alias, stmt.where, ctx)) {
      if (stmt.where && evaluate(stmt.where, { columns, row }, ctx) !== true) continue;
      if (set) {
        const next = set(row);
        ctx.tx.update(table.name, id, next);
        emit(next);
      } else {
        ctx.tx.delete(table.name, id);
        emit(row);
      }
    }
  }
  ctx.plan.push(result.command + ' on ' + table.name);
  return result;
}
