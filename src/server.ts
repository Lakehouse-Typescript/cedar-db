import {
  createPostgresProtocolServer,
  createScramVerifier,
  getPostgresTextCodec,
  PostgresError,
  type BoundParameter,
  type PostgresTextCodec,
  type QueryResult as WireResult,
  type QueryValue,
  type ResultColumn,
  type SessionContext,
} from 'postgres-protocol';
import { copy } from './copy.js';
import type { CedarDB, Connection } from './database.js';
import { CedarError, type Column, type QueryResult } from './types.js';

export interface ServerOptions {
  /** Bind an available loopback port by default. */
  port?: number;
  /** Restrict logins to this PostgreSQL username. */
  user?: string;
  /** Enable SCRAM-SHA-256 authentication for local connections. */
  password?: string;
}

export interface CedarServer {
  readonly port: number;
  close(): Promise<void>;
}

// PostgreSQL pg_type entries, in the order scalar OID, typlen, array OID.
const types: Record<string, [number, number, number]> = {
  boolean: [16, 1, 1000],
  bigint: [20, 8, 1016],
  smallint: [21, 2, 1005],
  integer: [23, 4, 1007],
  text: [25, -1, 1009],
  json: [114, -1, 199],
  real: [700, 4, 1021],
  'double precision': [701, 8, 1022],
  date: [1082, 4, 1182],
  timestamp: [1114, 8, 1115],
  timestamptz: [1184, 8, 1185],
  interval: [1186, 16, 1187],
  numeric: [1700, -1, 1231],
  uuid: [2950, 16, 2951],
  jsonb: [3802, -1, 3807],
};

const pgEpoch = Date.UTC(2000, 0, 1);

function wireType(type: string) {
  const base = type.replace(/(?:\[\])+$/, '');
  // Vector is an extension type with a database-specific OID. Send its text form.
  const [oid, size, array] = types[base] ?? types.text;
  return type === base ? { typeOid: oid, typeSize: size } : { typeOid: array, typeSize: -1 };
}

function column({ name, type }: Column): ResultColumn {
  return { name, ...wireType(type) };
}

function decodeText(value: Buffer, codec: PostgresTextCodec) {
  if (value.includes(0)) throw new PostgresError('Invalid zero byte in text', { code: '22021' });
  return codec.decode(value);
}

function parameter({ value, format, typeOid }: BoundParameter, codec: PostgresTextCodec): unknown {
  if (value === null) return null;
  // The engine applies casts from the statement's parameter context.
  if (format === 0) return decodeText(value, codec);
  const requireSize = (size: number) => {
    if (value.length !== size) {
      throw new PostgresError('Invalid binary parameter length', { code: '22P03' });
    }
  };
  switch (typeOid) {
    case 16:
      requireSize(1);
      return value[0] !== 0;
    case 20:
      requireSize(8);
      return value.readBigInt64BE();
    case 21:
      requireSize(2);
      return value.readInt16BE();
    case 23:
      requireSize(4);
      return value.readInt32BE();
    case 700:
      requireSize(4);
      return value.readFloatBE();
    case 701:
      requireSize(8);
      return value.readDoubleBE();
    case 1082:
    case 1114:
    case 1184: {
      requireSize(typeOid === 1082 ? 4 : 8);
      const offset =
        typeOid === 1082 ? value.readInt32BE() * 86_400_000 : Number(value.readBigInt64BE() / 1000n);
      const date = new Date(pgEpoch + offset);
      if (!Number.isFinite(date.getTime())) throw new PostgresError('Date out of range', { code: '22008' });
      return typeOid === 1082 ? date.toISOString().slice(0, 10) : date.toISOString();
    }
    case 2950: {
      requireSize(16);
      const hex = value.toString('hex');
      return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join(
        '-',
      );
    }
    case 25:
    case 1043:
    case 114:
      return decodeText(value, codec);
    case 3802:
      if (value[0] !== 1) throw new PostgresError('Invalid binary JSONB version', { code: '22P03' });
      return decodeText(value.subarray(1), codec);
    default:
      throw new PostgresError(`Binary parameters for type OID ${typeOid} are unsupported`, { code: '0A000' });
  }
}

function text(value: unknown, type: string): string {
  if (type.endsWith('[]') && Array.isArray(value)) {
    const elementType = type.slice(0, -2);
    const elements = value.map((item) => {
      if (item == null) return 'NULL';
      const s = text(item, elementType);
      return elementType.endsWith('[]') ? s : '"' + s.replace(/["\\]/g, '\\$&') + '"';
    });
    return '{' + elements.join(',') + '}';
  }
  if (type === 'boolean') return value ? 't' : 'f';
  if (type === 'timestamp' || type === 'timestamptz') {
    return String(value)
      .replace('T', ' ')
      .replace(/Z$/, type === 'timestamp' ? '' : '+00');
  }
  if (type === 'json' || type === 'jsonb' || type === 'vector') {
    return JSON.stringify(value, (_, item) => (typeof item === 'bigint' ? String(item) : item));
  }
  return String(value);
}

function field(value: unknown, type: string, codec: PostgresTextCodec): QueryValue {
  if (value == null) return null;
  const encoded = text(value, type);
  // The protocol selects the result format per column. Allocate binary buffers
  // only when a client actually requests them.
  return {
    text: encoded,
    get binary() {
      switch (type) {
        case 'boolean':
          return Buffer.from([value ? 1 : 0]);
        case 'uuid':
          return Buffer.from(encoded.replaceAll('-', ''), 'hex');
        case 'date':
        case 'timestamp':
        case 'timestamptz': {
          const bytes = Buffer.alloc(types[type][1]);
          const offset = Date.parse(String(value)) - pgEpoch;
          if (type === 'date') bytes.writeInt32BE(offset / 86_400_000);
          else bytes.writeBigInt64BE(BigInt(offset) * 1000n);
          return bytes;
        }
        case 'integer':
        case 'bigint':
        case 'smallint':
        case 'real':
        case 'double precision': {
          const bytes = Buffer.alloc(types[type][1]);
          if (type === 'integer') bytes.writeInt32BE(Number(value));
          else if (type === 'bigint') bytes.writeBigInt64BE(BigInt(encoded));
          else if (type === 'smallint') bytes.writeInt16BE(Number(value));
          else if (type === 'real') bytes.writeFloatBE(Number(value));
          else bytes.writeDoubleBE(Number(value));
          return bytes;
        }
        case 'jsonb':
          return Buffer.concat([Buffer.from([1]), codec.encode(encoded)]);
        case 'json':
        case 'text':
        case 'vector':
        case 'unknown':
          return codec.encode(encoded);
        default:
          return undefined;
      }
    },
  };
}

function result(
  query: QueryResult,
  session: Connection,
  codec: PostgresTextCodec,
  extended = false,
): WireResult {
  const { command, rowCount, columns, values } = query;
  const commandTag =
    command === 'INSERT'
      ? `INSERT 0 ${rowCount}`
      : ['SELECT', 'UPDATE', 'DELETE', 'COPY'].includes(command)
        ? `${command} ${rowCount}`
        : command;
  const status = { commandTag, transactionStatus: session.transactionStatus };
  if (!columns.length) return status;
  async function* rows() {
    for (const row of values) {
      yield row.map((value, i) => {
        if (value == null) return null;
        return extended ? field(value, columns[i].type, codec) : text(value, columns[i].type);
      });
    }
  }
  return {
    ...status,
    columns: columns.map(column),
    rows: rows(),
  };
}

/** Serve a shared database on 127.0.0.1 with an independent session per client. */
export async function startServer(db: CedarDB, options: ServerOptions = {}): Promise<CedarServer> {
  const { port = 0, user, password } = options;
  const verifier = password === undefined ? undefined : createScramVerifier(password);
  const allowed = (name: string) => user === undefined || name === user;
  const sessions = new WeakMap<SessionContext, Connection>();

  async function run<T>(context: SessionContext, action: (session: Connection) => Promise<T>): Promise<T> {
    const session = sessions.get(context)!;
    try {
      return await action(session);
    } catch (error) {
      context.transactionStatus = session.transactionStatus;
      if (error instanceof CedarError) throw new PostgresError(error.message, { code: error.code });
      throw error;
    }
  }

  const server = createPostgresProtocolServer({
    host: '127.0.0.1',
    port,
    serverVersion: '16.0',
    parameterStatus: { TimeZone: 'UTC' },
    authentication:
      verifier === undefined
        ? { mode: 'trust' }
        : {
            mode: 'scram-sha-256',
            getVerifier: (request) => (allowed(request.user) ? verifier : null),
          },
    onConnect(context) {
      if (!allowed(context.user)) {
        throw new PostgresError('User is not allowed to connect', { code: '28000', severity: 'FATAL' });
      }
      sessions.set(context, db.connect());
    },
    async onClose(context) {
      await sessions.get(context)?.close();
      sessions.delete(context);
    },
    onError(_error, context) {
      // Bind and format errors can occur between the engine's SQL calls.
      if (context) sessions.get(context)?.failTransaction();
    },
    describe: ({ context, query, parameterTypes }) =>
      run(context, async (session) => {
        // Describing a prepared INSERT or UPDATE must leave all data untouched.
        const description = await session.describe(query);
        return {
          parameterTypes: description.parameterTypes.map(
            (type, i) => parameterTypes[i] || wireType(type).typeOid,
          ),
          columns: description.columns.length ? description.columns.map(column) : undefined,
        };
      }),
    execute: ({ context, input }) =>
      run(context, async (session) => {
        const codec = getPostgresTextCodec(context.clientEncoding);
        if (input.mode === 'simple') {
          if (/^\s*(?:copy\b|--|\/\*)/i.test(input.query)) {
            const transfer = await copy(session, input.query, codec, text);
            if (transfer) return transfer;
          }
          const results = await session.queryMany(input.query);
          return results.map((query) => result(query, session, codec));
        }
        const params = input.parameters.map((p) => parameter(p, codec));
        return result(await session.query(input.query, params), session, codec, true);
      }),
  });
  const address = await server.listen();
  if (address === null || typeof address === 'string') {
    await server.close();
    throw new Error('Expected a loopback TCP address');
  }
  return { port: address.port, close: () => server.close() };
}
