import { displayTimestamp, timestampISO, timestampType } from './timestamp.js';
import { execute, outcome } from './execute.js';
import { parseSQL, type Parsed, type Command } from './parser.js';
import { Store, type Transaction } from './storage.js';
import { CedarError, type Context, type Description, type QueryResult } from './types.js';
import { copyRows, type Outcome } from './mutations.js';

export type QueryParameters = readonly unknown[];
export type QueryRow = Record<string, unknown>;
interface Block {
  tx: Transaction;
  now: string;
  failed: boolean;
  explicit: boolean;
}

function result<T>(data: Outcome): QueryResult<T> {
  // Rows may reference immutable snapshot data. Only detach values crossing the public API.
  const values = structuredClone(data.values);
  data.columns.forEach(({ type }, i) => {
    if (timestampType.test(type)) for (const row of values) row[i] = displayTimestamp(row[i]);
  });
  const rows = values.map((row) => Object.fromEntries(data.columns.map((col, i) => [col.name, row[i]])) as T);
  return { ...data, values, rows };
}
function context(block: Block, params: QueryParameters, n: number, describe = false): Context {
  return {
    tx: block.tx,
    now: block.now,
    params,
    parameterTypes: Array(n).fill('unknown'),
    describe,
    plan: [],
    ctes: new Map(),
    expressionTypes: new WeakMap(),
    coercions: new WeakMap(),
    bound: new WeakMap(),
  };
}
function aborted(): never {
  throw new CedarError(
    '25P02',
    'current transaction is aborted, commands ignored until end of transaction block',
  );
}
function control(stmt: Command) {
  return ['begin', 'start transaction', 'commit', 'rollback', 'savepoint', 'rollback to', 'release'].includes(
    stmt.type,
  );
}
export class Connection {
  private block?: Block;
  private ended = false;
  private managed = false;
  private readonly cache = new Map<string, Parsed[]>();
  constructor(
    protected readonly store: Store,
    private readonly onClose?: (session: Connection) => void,
  ) {}
  get closed() {
    return this.ended;
  }
  get transactionStatus(): 'I' | 'T' | 'E' {
    return !this.block ? 'I' : this.block.failed ? 'E' : 'T';
  }
  failTransaction(): void {
    if (this.block) this.block.failed = true;
  }
  private check() {
    if (this.closed) throw new CedarError('08003', 'Connection is closed');
  }
  private start(explicit: boolean, readOnly = false): Block {
    return { tx: this.store.begin(readOnly), now: timestampISO(new Date()), failed: false, explicit };
  }
  private finish(commit: boolean) {
    const block = this.block;
    this.block = undefined;
    if (!block) return;
    if (commit && !block.failed) block.tx.commit();
    else block.tx.rollback();
  }
  private command({ statement: stmt, parameters }: Parsed, params: QueryParameters): Outcome {
    if (this.block?.failed && !['rollback', 'rollback to', 'commit'].includes(stmt.type)) aborted();
    if (params.length !== parameters)
      throw new CedarError('08P01', 'expected ' + parameters + ' parameters, received ' + params.length);
    if (this.managed && ['begin', 'start transaction', 'rollback', 'commit'].includes(stmt.type))
      throw new CedarError('25001', 'transaction callback owns this transaction');
    switch (stmt.type) {
      case 'begin':
      case 'start transaction': {
        if (this.block?.explicit) throw new CedarError('25001', 'there is already a transaction in progress');
        this.finish(true);
        if (stmt.type === 'begin' && stmt.isolationLevel === 'serializable')
          throw new CedarError('0A000', 'serializable isolation is unsupported');
        this.block = this.start(true, stmt.type === 'begin' && stmt.writeable === 'read only');
        return outcome('BEGIN');
      }
      case 'rollback':
      case 'commit': {
        const commit = stmt.type === 'commit' && !this.block?.failed;
        this.finish(commit);
        return outcome(commit ? 'COMMIT' : 'ROLLBACK');
      }
      case 'savepoint':
      case 'release':
      case 'rollback to': {
        if (!this.block?.explicit) throw new CedarError('25P01', 'savepoints require a transaction block');
        if (stmt.type === 'savepoint') this.block.tx.savepoint(stmt.name);
        if (stmt.type === 'release') this.block.tx.release(stmt.name);
        if (stmt.type === 'rollback to') {
          this.block.tx.rollbackTo(stmt.name);
          this.block.failed = false;
        }
        return outcome(stmt.type === 'rollback to' ? 'ROLLBACK' : stmt.type.toUpperCase());
      }
      default: {
        this.block ??= this.start(false);
        return execute(stmt, context(this.block, params, parameters));
      }
    }
  }
  private parse(sql: string): Parsed[] {
    const cached = this.cache.get(sql);
    if (cached) return cached;
    const parsed = parseSQL(sql);
    if (sql.length <= 8192 && parsed.length === 1) {
      if (this.cache.size >= 128) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(sql, parsed);
    }
    return parsed;
  }
  private run<T>(sql: string, params: QueryParameters): QueryResult<T>[] {
    this.check();
    try {
      const statements = this.parse(sql);
      if (params.length && statements.length !== 1)
        throw new CedarError('42601', 'parameters require one statement');
      const results = statements.map((stmt) => result<T>(this.command(stmt, params)));
      if (this.block && !this.block.explicit) this.finish(true);
      return results;
    } catch (error) {
      if (this.block?.explicit) this.failTransaction();
      else this.finish(false);
      throw error;
    }
  }
  async copyFrom(
    table: string,
    columns: readonly string[] | undefined,
    rows: Iterable<readonly unknown[]>,
  ): Promise<number> {
    this.check();
    if (this.block?.failed) aborted();
    const block = this.block ?? this.start(false);
    try {
      const count = copyRows(context(block, [], 0), table, columns, rows);
      if (!this.block) block.tx.commit();
      return count;
    } catch (error) {
      if (this.block) this.failTransaction();
      else block.tx.rollback();
      throw error;
    }
  }
  async queryMany<T = QueryRow>(sql: string, params: QueryParameters = []): Promise<QueryResult<T>[]> {
    return this.run<T>(sql, params);
  }
  async query<T = QueryRow>(sql: string, params: QueryParameters = []): Promise<QueryResult<T>> {
    return this.run<T>(sql, params).at(-1) ?? result<T>(outcome(''));
  }
  async all<T = QueryRow>(sql: string, params: QueryParameters = []): Promise<T[]> {
    return (await this.query<T>(sql, params)).rows;
  }
  async get<T = QueryRow>(sql: string, params: QueryParameters = []): Promise<T | undefined> {
    return (await this.query<T>(sql, params)).rows[0];
  }
  async exec(sql: string, params: QueryParameters = []): Promise<void> {
    this.run(sql, params);
  }
  sql<T = QueryRow>(parts: TemplateStringsArray, ...values: unknown[]): Promise<QueryResult<T>> {
    const text = parts.reduce((sql, piece, i) => sql + '$' + i + piece);
    return this.query<T>(text, values);
  }
  async describe(sql: string): Promise<Description> {
    this.check();
    let temporary: Block | undefined;
    try {
      const parsed = this.parse(sql);
      if (parsed.length !== 1) throw new CedarError('42601', 'expected a single SQL statement');
      const [{ statement, parameters }] = parsed;
      if (this.block?.failed && !['commit', 'rollback', 'rollback to'].includes(statement.type)) aborted();
      if (control(statement)) return { columns: [], parameterTypes: [] };
      const block = this.block ?? (temporary = this.start(false));
      const ctx = context(block, [], parameters, true);
      return { columns: execute(statement, ctx).columns, parameterTypes: ctx.parameterTypes };
    } catch (error) {
      this.failTransaction();
      throw error;
    } finally {
      temporary?.tx.rollback();
    }
  }
  async prepare<T = QueryRow>(sql: string): Promise<PreparedStatement<T>> {
    const description = await this.describe(sql);
    return new PreparedStatement<T>(this, sql, description);
  }
  async transaction<T>(
    fn: (session: Connection) => Promise<T> | T,
    options: { readOnly?: boolean } = {},
  ): Promise<T> {
    this.check();
    if (this.block) throw new CedarError('25001', 'there is already a transaction in progress');
    this.block = this.start(true, options.readOnly);
    this.managed = true;
    try {
      const value = await fn(this);
      this.check();
      if (this.block.failed) aborted();
      this.finish(true);
      return value;
    } catch (err) {
      this.finish(false);
      throw err;
    } finally {
      this.managed = false;
    }
  }
  async close(): Promise<void> {
    if (this.ended) return;
    this.finish(false);
    this.ended = true;
    this.cache.clear();
    this.onClose?.(this);
  }
  async [Symbol.asyncDispose]() {
    await this.close();
  }
}

export class PreparedStatement<T = QueryRow> {
  private closed = false;
  constructor(
    private session: Connection,
    readonly text: string,
    readonly description: Description,
  ) {}
  async query(params: QueryParameters = []): Promise<QueryResult<T>> {
    if (this.closed) throw new CedarError('26000', 'prepared statement is closed');
    return this.session.query<T>(this.text, params);
  }
  async all(params: QueryParameters = []): Promise<T[]> {
    return (await this.query(params)).rows;
  }
  async get(params: QueryParameters = []): Promise<T | undefined> {
    return (await this.query(params)).rows[0];
  }
  async close() {
    this.closed = true;
  }
  async [Symbol.asyncDispose]() {
    await this.close();
  }
}

export class CedarDB extends Connection {
  private readonly sessions = new Set<Connection>();
  private constructor(path?: string) {
    super(new Store(path));
  }
  static async open(path?: string): Promise<CedarDB> {
    return new CedarDB(path);
  }
  connect(): Connection {
    if (this.closed) throw new CedarError('08003', 'Database is closed');
    const c = new Connection(this.store, (s) => this.sessions.delete(s));
    this.sessions.add(c);
    return c;
  }
  // A callback gets a private session so unrelated requests on db stay outside it.
  override async transaction<T>(
    fn: (session: Connection) => Promise<T> | T,
    options: { readOnly?: boolean } = {},
  ): Promise<T> {
    if (this.transactionStatus !== 'I')
      throw new CedarError('25001', 'there is already a transaction in progress');
    const session = this.connect();
    try {
      return await session.transaction(fn, options);
    } finally {
      await session.close();
    }
  }
  override async close() {
    if (this.closed) return;
    const pending = [super.close(), ...Array.from(this.sessions, (c) => c.close())];
    this.store.close();
    await Promise.all(pending);
  }
}
export const open = CedarDB.open;
