import { storedTimestamp, timestampType } from './timestamp.js';
import { DurableLog } from './persistence.js';
import {
  emptyTable,
  lookup,
  range,
  replace,
  rowAt,
  validateCatalog,
  validateChildren,
  validateParents,
  type Bounds,
  type Identity,
  type StoredRow,
  type Table,
} from './table.js';
import { CedarError, type Row, type TableDef } from './types.js';

export type { Bounds, StoredRow };
type Catalog = Map<string, Table>;
type Changes = Map<string, Set<number>>;
type Write =
  | { name: string; drop: true }
  | {
      name: string;
      drop: false;
      def?: TableDef;
      removed: number[];
      rows: StoredRow[];
      serials: Map<string, number>;
      nextId: number;
    };

function conflict(name: string): never {
  throw new CedarError('40001', `conflict with concurrent transaction on "${name}"`);
}

function missing(name: string): never {
  throw new CedarError('42P01', `relation "${name}" does not exist`);
}

// Schema changes get a complete relation image. Row edits only log the IDs
// being replaced and their final values, even after several updates in one tx.
function change(name: string, table: Table, ids?: Set<number>): Exclude<Write, { drop: true }>;
function change(name: string, table?: Table, ids?: Set<number>): Write;
function change(name: string, table?: Table, ids?: Set<number>): Write {
  if (!table) return { name, drop: true };
  const { serials, nextId } = table.identity;
  const rows: StoredRow[] = [];
  if (ids) {
    for (const id of ids) {
      const row = rowAt(table, id);
      if (row) rows.push(row);
    }
  }
  return {
    name,
    drop: false,
    def: ids ? undefined : table.def,
    serials,
    nextId,
    removed: ids ? [...ids] : [],
    rows: ids ? rows : [...table.rows],
  };
}

function applyRows(table: Table, removed: number[], rows: StoredRow[]): Table {
  // Delete all old keys first to allow keys to move between rows in one commit.
  for (const id of removed) {
    const old = rowAt(table, id);
    if (old) table = replace(table, old);
  }
  for (const row of rows) table = replace(table, undefined, row);
  return table;
}

function replay(tables: Catalog, writes: Write[]) {
  for (const entry of writes) {
    if (entry.drop) tables.delete(entry.name);
    else {
      const table = entry.def ? emptyTable(entry.def) : tables.get(entry.name)!;
      table.identity.nextId = entry.nextId;
      for (const [key, value] of entry.serials) table.identity.serials.set(key, value);
      // Older logs stored millisecond ISO strings. Normalize before rebuilding ordered indexes.
      table.def.columns.forEach(({ type }, i) => {
        if (timestampType.test(type))
          for (const { values } of entry.rows) values[i] = storedTimestamp(values[i]);
      });
      tables.set(entry.name, applyRows(table, entry.removed, entry.rows));
    }
  }
}

export class Store {
  private readonly log?: DurableLog<Write[]>;
  private readonly sessions = new Set<Transaction>();
  private closed = false;
  catalog: Catalog = new Map();

  constructor(path?: string) {
    if (path !== undefined && path !== ':memory:') {
      this.log = new DurableLog<Write[]>(path, [], (writes) => replay(this.catalog, writes));
      try {
        validateCatalog(this.catalog);
        for (const table of this.catalog.values()) {
          if (table.def.foreignKeys.length)
            for (const row of table.rows) validateParents(this.catalog, table, row);
        }
      } catch (error) {
        this.log.close();
        throw error;
      }
    }
  }

  begin(readOnly = false): Transaction {
    if (this.closed) throw new CedarError('08003', 'Database is closed');
    const tx = new Transaction(this, readOnly);
    this.sessions.add(tx);
    return tx;
  }

  finish(tx: Transaction) {
    this.sessions.delete(tx);
  }

  publish(tx: Transaction, base: Catalog, local: Catalog, touched: Changes) {
    if (!touched.size) return;
    const result = new Map(this.catalog);
    const writes: Write[] = [];
    for (const [name, ids] of touched) {
      const original = base.get(name);
      const current = this.catalog.get(name);
      const next = local.get(name);
      const ddl = original?.def !== next?.def;
      if (!original && !next) continue;
      if (ddl && current) {
        for (const owner of current.identity.locks.values()) if (owner !== tx) conflict(name);
      }
      if (current !== original) {
        if (ddl || !original || !current || !next || original.def !== current.def) conflict(name);
        for (const id of ids) if (rowAt(original, id) !== rowAt(current, id)) conflict(name);
        const edit = change(name, next, ids);
        result.set(name, applyRows(current, edit.removed, edit.rows));
        if (this.log) writes.push(edit);
      } else {
        if (next) result.set(name, next);
        else result.delete(name);
        if (this.log) writes.push(change(name, next, ddl ? undefined : ids));
      }
    }
    if (this.catalog !== base) {
      // Snapshot checks alone miss a concurrent parent delete and child insert.
      validateCatalog(result);
      for (const table of result.values()) {
        const name = table.def.name;
        const concurrent = (key: string) => base.get(key) !== this.catalog.get(key);
        if (
          table.def.foreignKeys.some(
            (fk) =>
              (touched.has(fk.table) && concurrent(name)) || (touched.has(name) && concurrent(fk.table)),
          )
        ) {
          for (const row of table.rows) validateParents(result, table, row);
        }
      }
    }
    if (writes.length) this.log!.append(writes, () => this.snapshot());
    this.catalog = result;
  }

  private snapshot() {
    return [...this.catalog].map(([name, table]) => change(name, table));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const tx of this.sessions) tx.rollback();
    this.log?.close(() => this.snapshot());
  }
}

interface Savepoint {
  name: string;
  catalog: Catalog;
  touched: Changes;
  lockCount: number;
}

function copyChanges(changes: Changes): Changes {
  return new Map([...changes].map(([name, ids]) => [name, new Set(ids)]));
}

export class Transaction {
  private readonly base: Catalog;
  private catalog: Catalog;
  private touched: Changes = new Map();
  private readonly held: [Identity, number][] = [];
  private readonly savepoints: Savepoint[] = [];
  private active = true;

  constructor(
    private readonly store: Store,
    readonly readOnly: boolean,
  ) {
    this.base = store.catalog;
    this.catalog = new Map(this.base);
  }

  private check(writable = false) {
    if (!this.active) throw new CedarError('25P01', 'Transaction has ended');
    if (writable && this.readOnly) throw new CedarError('25006', 'Current transaction is read-only');
  }

  private get(name: string): Table {
    this.check();
    return this.catalog.get(name) ?? missing(name);
  }

  private touch(name: string, id?: number) {
    let ids = this.touched.get(name);
    if (!ids) this.touched.set(name, (ids = new Set()));
    if (id !== undefined) ids.add(id);
  }

  table(name: string): TableDef {
    return this.get(name).def;
  }

  tables(): TableDef[] {
    this.check();
    return [...this.catalog.values()].map((t) => t.def);
  }

  private schema(name: string, replacement?: Table) {
    const next = new Map(this.catalog);
    if (replacement) next.set(name, replacement);
    else next.delete(name);
    validateCatalog(next);
    this.catalog = next;
    this.touch(name);
  }

  create(def: TableDef) {
    this.check(true);
    if (this.catalog.has(def.name)) throw new CedarError('42P07', `relation "${def.name}" already exists`);
    this.schema(def.name, emptyTable(structuredClone(def)));
  }

  drop(name: string) {
    this.check(true);
    this.get(name);
    for (const { def } of this.catalog.values()) {
      if (def.name !== name && def.foreignKeys.some((fk) => fk.table === name))
        throw new CedarError('2BP01', `cannot drop table "${name}" because "${def.name}" depends on it`);
    }
    this.schema(name);
  }

  alter(def: TableDef) {
    this.check(true);
    const old = this.get(def.name);
    let table = emptyTable(structuredClone(def), old.identity);
    for (const row of old.rows) table = replace(table, undefined, row);
    this.schema(def.name, table);
  }

  nextSerial(name: string, column: string): number {
    this.check(true);
    const { serials } = this.get(name).identity;
    const value = (serials.get(column) ?? 0) + 1;
    serials.set(column, value);
    return value;
  }

  scan(name: string): Iterable<StoredRow> {
    return this.get(name).rows;
  }

  lookup(name: string, columns: string[], values: Row): Iterable<StoredRow> | undefined {
    return lookup(this.get(name), columns, values);
  }

  range(
    name: string,
    columns: string[],
    values: Row,
    column: string,
    bounds: Bounds,
  ): Iterable<StoredRow> | undefined {
    return range(this.get(name), columns, values, column, bounds);
  }

  lock(name: string, id: number, skipLocked = false): boolean {
    this.check(true);
    const table = this.get(name);
    const base = this.base.get(name);
    if (base?.identity === table.identity) {
      const current = this.store.catalog.get(name);
      if (!current || current.def !== base.def || rowAt(current, id) !== rowAt(base, id)) conflict(name);
    }
    if (!rowAt(table, id)) return false;
    const { locks } = table.identity;
    const owner = locks.get(id);
    if (owner === this) return true;
    if (owner) {
      if (skipLocked) return false;
      conflict(name);
    }
    locks.set(id, this);
    this.held.push([table.identity, id]);
    return true;
  }

  private write(name: string, id: number, old?: StoredRow, values?: Row) {
    const table = this.get(name);
    const next = values && {
      id,
      values: values.map((v) => (v !== null && typeof v === 'object' ? structuredClone(v) : v)),
    };
    const updated = replace(table, old, next);
    if (next) validateParents(this.catalog, updated, next);
    if (old) validateChildren(this.catalog, table, old, next);
    this.catalog.set(name, updated);
    this.touch(name, id);
  }

  insert(name: string, values: Row): number {
    this.check(true);
    const id = this.get(name).identity.nextId++;
    this.write(name, id, undefined, values);
    return id;
  }

  update(name: string, id: number, values: Row) {
    if (this.lock(name, id)) this.write(name, id, rowAt(this.get(name), id), values);
  }

  delete(name: string, id: number) {
    if (this.lock(name, id)) this.write(name, id, rowAt(this.get(name), id));
  }

  savepoint(name: string) {
    this.check();
    this.savepoints.push({
      name,
      catalog: new Map(this.catalog),
      touched: copyChanges(this.touched),
      lockCount: this.held.length,
    });
  }

  private find(name: string): number {
    this.check();
    const i = this.savepoints.findLastIndex((s) => s.name === name);
    if (i < 0) throw new CedarError('3B001', `savepoint "${name}" does not exist`);
    return i;
  }

  release(name: string) {
    this.savepoints.length = this.find(name);
  }

  rollbackTo(name: string) {
    const i = this.find(name);
    const point = this.savepoints[i];
    this.savepoints.length = i + 1;
    this.catalog = new Map(point.catalog);
    this.touched = copyChanges(point.touched);
    this.unlock(point.lockCount);
  }

  private unlock(keep: number) {
    while (this.held.length > keep) {
      const [table, id] = this.held.pop()!;
      table.locks.delete(id);
    }
  }

  commit() {
    this.check();
    try {
      this.store.publish(this, this.base, this.catalog, this.touched);
    } finally {
      this.rollback();
    }
  }

  rollback() {
    this.unlock(0);
    this.active = false;
    this.store.finish(this);
  }
}
