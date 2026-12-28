import { OrderedSet } from './tree.js';
import { CedarError, type ForeignKey, type IndexDef, type Row, type TableDef } from './types.js';
import { compare } from './values.js';

export interface StoredRow {
  id: number;
  values: Row;
}

interface Index {
  def: IndexDef;
  positions: number[];
  entries: OrderedSet<StoredRow>;
}

// Physical identity is shared by versions of a relation. Reservations and
// sequence allocation must be visible even to a writer on an older snapshot.
export class Identity {
  nextId = 1;
  readonly serials = new Map<string, number>();
  readonly locks = new Map<number, object>();
}

export interface Table {
  def: TableDef;
  identity: Identity;
  rows: OrderedSet<StoredRow>;
  indexes: Index[];
}

export function positions(def: TableDef, names: string[]): number[] {
  return names.map((name) => {
    const pos = def.columns.findIndex((c) => c.name === name);
    if (pos < 0) throw new CedarError('42703', `column "${name}" of relation "${def.name}" does not exist`);
    return pos;
  });
}

function compareKeys(a: Row, b: Row, columns: number[]): number {
  for (const i of columns) {
    const d = compare(a[i], b[i]);
    if (d !== 0) return d;
  }
  return 0;
}

export function emptyTable(def: TableDef, identity = new Identity()): Table {
  if (new Set(def.columns.map((c) => c.name)).size !== def.columns.length)
    throw new CedarError('42701', 'Duplicate column name');
  if (def.indexes.filter((i) => i.primary).length > 1)
    throw new CedarError('42P16', 'A table can have one primary key');
  const keys = [...def.indexes];
  for (const fk of def.foreignKeys) {
    if (!keys.some((k) => fk.columns.every((col, j) => k.columns[j] === col)))
      keys.push({ columns: fk.columns, name: '', unique: false });
  }
  const indexes = keys.map((index) => {
    if (!index.columns.length || new Set(index.columns).size !== index.columns.length)
      throw new CedarError('42701', 'Expected distinct index columns');
    const cols = positions(def, index.columns);
    const entries = new OrderedSet<StoredRow>((a, b) => compareKeys(a.values, b.values, cols) || a.id - b.id);
    return { def: index, positions: cols, entries };
  });
  return { def, identity, indexes, rows: new OrderedSet((a, b) => a.id - b.id) };
}

export function rowAt(table: Table, id: number) {
  return table.rows.find((row) => row.id - id);
}

// Check constraints against the new version of each index before publishing
// any edits, so a failed multi-index write leaves no partial index changes.
export function replace(table: Table, old: StoredRow | undefined, next?: StoredRow): Table {
  if (next) {
    if (next.values.length !== table.def.columns.length)
      throw new CedarError('42601', 'Row width must match the table definition');
    for (const [i, col] of table.def.columns.entries()) {
      if (!col.nullable && next.values[i] == null)
        throw new CedarError('23502', `null value in column "${col.name}" violates not-null constraint`);
    }
  }
  const indexes = table.indexes.map((index) => {
    const { def, positions: cols } = index;
    let entries = old ? index.entries.delete(old) : index.entries;
    if (next) {
      if (def.primary || def.unique) {
        const hasNull = cols.some((i) => next.values[i] == null);
        if (hasNull && def.primary)
          throw new CedarError('23502', `Primary key "${def.name}" requires non-null values`);
        if (!hasNull && entries.find((row) => compareKeys(row.values, next.values, cols)))
          throw new CedarError('23505', `duplicate key value violates unique constraint "${def.name}"`);
      }
      entries = entries.add(next);
    }
    return { ...index, entries };
  });
  const rows = next ? table.rows.add(next) : table.rows.delete(old!);
  return { ...table, indexes, rows };
}

function* filter(rows: Iterable<StoredRow>, columns: number[], values: Row): Iterable<StoredRow> {
  for (const row of rows) {
    if (columns.every((col, i) => compare(row.values[col], values[i]) === 0)) yield row;
  }
}

export function lookup(table: Table, columns: string[], values: Row): Iterable<StoredRow> | undefined {
  if (columns.length !== values.length)
    throw new CedarError('42601', 'Expected a value for every lookup column');
  let best: Index | undefined;
  let order: number[] = [];
  for (const index of table.indexes) {
    const prefix: number[] = [];
    for (const name of index.def.columns) {
      const i = columns.indexOf(name);
      if (i < 0) break;
      prefix.push(i);
    }
    if (prefix.length > order.length) {
      order = prefix;
      best = index;
    }
  }
  if (!best) return undefined;
  const cols = best.positions;
  const rows = best.entries.matches((row) => {
    for (let j = 0; j < order.length; ++j) {
      const d = compare(row.values[cols[j]], values[order[j]]);
      if (d !== 0) return d;
    }
    return 0;
  });
  return order.length === columns.length ? rows : filter(rows, positions(table.def, columns), values);
}

interface Bound {
  value: unknown;
  inclusive: boolean;
}

export interface Bounds {
  lower?: Bound;
  upper?: Bound;
}

// A range in a compound index is contiguous when all earlier keys are
// fixed. The tree can then prune subtrees on either side of the interval.
export function range(
  table: Table,
  columns: string[],
  values: Row,
  column: string,
  { lower, upper }: Bounds,
): Iterable<StoredRow> | undefined {
  if (columns.length !== values.length)
    throw new CedarError('42601', 'Expected a value for every lookup column');
  const index = table.indexes.find(
    ({ def }) =>
      def.columns[columns.length] === column && columns.every((name, i) => def.columns[i] === name),
  );
  if (!index) return undefined;
  if ((lower && lower.value == null) || (upper && upper.value == null)) return [];
  return index.entries.matches((row) => {
    for (let i = 0; i < values.length; ++i) {
      const d = compare(row.values[index.positions[i]], values[i]);
      if (d !== 0) return d;
    }
    const value = row.values[index.positions[columns.length]];
    if (value == null) return 1;
    if (lower) {
      const d = compare(value, lower.value);
      if (d < 0 || (d === 0 && !lower.inclusive)) return -1;
    }
    if (upper) {
      const d = compare(value, upper.value);
      if (d > 0 || (d === 0 && !upper.inclusive)) return 1;
    }
    return 0;
  });
}

function parentKey(fk: ForeignKey, parent: Table): string[] {
  const cols = fk.references.length ? fk.references : parent.def.indexes.find((i) => i.primary)?.columns;
  if (!cols) throw new CedarError('42830', `Table "${fk.table}" has no primary key`);
  return cols;
}

const numericTypes = new Set(['smallint', 'integer', 'bigint', 'numeric', 'real', 'double precision']);

export function validateCatalog(tables: Map<string, Table>) {
  const names = new Set(tables.keys());
  for (const { def } of tables.values()) {
    for (const index of def.indexes) {
      if (names.has(index.name)) throw new CedarError('42P07', `relation "${index.name}" already exists`);
      names.add(index.name);
    }
    for (const fk of def.foreignKeys) {
      const parent = tables.get(fk.table);
      if (!parent) throw new CedarError('42P01', `relation "${fk.table}" does not exist`);
      const refs = parentKey(fk, parent);
      const remote = positions(parent.def, refs);
      if (
        !fk.columns.length ||
        fk.columns.length !== refs.length ||
        new Set(refs).size !== refs.length ||
        new Set(fk.columns).size !== fk.columns.length
      )
        throw new CedarError('42830', 'Foreign keys require matching, distinct column lists');
      for (const [j, column] of positions(def, fk.columns).entries()) {
        const a = def.columns[column].type;
        const b = parent.def.columns[remote[j]].type;
        if (a !== b && !(numericTypes.has(a) && numericTypes.has(b)))
          throw new CedarError('42804', `Foreign key types ${a} and ${b} are incompatible`);
      }
      if (
        !parent.def.indexes.some(
          (i) =>
            (i.unique || i.primary) &&
            i.columns.length === refs.length &&
            refs.every((c) => i.columns.includes(c)),
        )
      )
        throw new CedarError(
          '42830',
          `no unique constraint matching given keys for referenced table "${fk.table}"`,
        );
    }
  }
}

function violation(child: TableDef, parent: TableDef): never {
  throw new CedarError(
    '23503',
    `foreign key constraint on "${child.name}" requires a matching row in "${parent.name}"`,
  );
}

export function validateParents(tables: Map<string, Table>, table: Table, row: StoredRow) {
  for (const fk of table.def.foreignKeys) {
    const key = positions(table.def, fk.columns).map((i) => row.values[i]);
    if (key.some((v) => v == null)) continue;
    const parent = fk.table === table.def.name ? table : tables.get(fk.table)!;
    const match = lookup(parent, parentKey(fk, parent), key)!;
    if (match[Symbol.iterator]().next().done) violation(table.def, parent.def);
  }
}

export function validateChildren(tables: Map<string, Table>, table: Table, old: StoredRow, next?: StoredRow) {
  for (const child of tables.values()) {
    for (const fk of child.def.foreignKeys) {
      if (fk.table !== table.def.name) continue;
      const cols = positions(table.def, parentKey(fk, table));
      if (next && compareKeys(old.values, next.values, cols) === 0) continue;
      const key = cols.map((i) => old.values[i]);
      if (key.some((v) => v == null)) continue;
      for (const ref of lookup(child, fk.columns, key)!) {
        if (child.identity !== table.identity || ref.id !== old.id) violation(child.def, table.def);
      }
    }
  }
}
