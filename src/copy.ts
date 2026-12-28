import { isUtf8 } from 'node:buffer';
import {
  PostgresError,
  type CopyInResult,
  type CopyOutResult,
  type PostgresTextCodec,
} from 'postgres-protocol';
import type { Connection } from './database.js';
import { tokenize } from './parser.js';
import { CedarError, unsupported } from './types.js';

function syntax(): never {
  throw new CedarError('42601', 'Expected COPY table [(columns)] FROM STDIN or TO STDOUT');
}

function parse(sql: string) {
  const commands = tokenize(sql);
  const first = commands.next();
  if (first.done || first.value[0].text.toLowerCase() !== 'copy') return;
  if (!commands.next().done) unsupported('COPY in a multi-statement query');
  const tokens = first.value.map((t) => t.text);
  let i = 1;
  function accept(word: string) {
    if (tokens[i]?.toLowerCase() !== word) return false;
    i++;
    return true;
  }
  function identifier() {
    const s = tokens[i++];
    if (s?.startsWith('"') && s.length > 2) return s.slice(1, -1).replaceAll('""', '"');
    if (s && /^[a-z_][a-z_$0-9]*$/i.test(s)) return s.toLowerCase();
    return syntax();
  }
  let table = identifier();
  if (accept('.')) {
    if (table !== 'public') throw new CedarError('3F000', 'Unknown schema ' + table);
    table = identifier();
  }
  let columns: string[] | undefined;
  if (accept('(')) {
    columns = [identifier()];
    while (accept(',')) columns.push(identifier());
    if (!accept(')')) syntax();
    if (new Set(columns).size !== columns.length) throw new CedarError('42701', 'Duplicate COPY column');
  }
  const input = accept('from');
  if (!input && !accept('to')) syntax();
  if (!accept(input ? 'stdin' : 'stdout')) unsupported('COPY source or destination');
  let csv = false,
    header = false;
  if (i < tokens.length) {
    accept('with');
    const list = accept('(');
    const seen = new Set<string>();
    do {
      const option = tokens[i]?.toLowerCase();
      if (seen.has(option)) syntax();
      seen.add(option);
      if (accept('format')) {
        csv = accept('csv');
        if (!csv && !accept('text')) unsupported('COPY format');
      } else if (!list && accept('csv')) csv = true;
      else if (accept('header')) {
        header = !(accept('false') || accept('off') || accept('0'));
        if (header) accept('true') || accept('on') || accept('1');
      } else unsupported('COPY option ' + option);
    } while (list ? accept(',') : i < tokens.length);
    if (list && !accept(')')) syntax();
  }
  if (i !== tokens.length) syntax();
  return { table, columns, input, csv, header };
}

const escapes: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\' };
const escaped = Object.fromEntries(Object.entries(escapes).map(([k, v]) => [v, '\\' + k]));

function encode(value: string | null, csv: boolean) {
  if (value === null) return csv ? '' : '\\N';
  if (!csv) return value.replace(/[\b\f\n\r\t\v\\]/g, (c) => escaped[c]);
  return !value || /[,"\r\n]/.test(value) || value === '\\.'
    ? '"' + value.replaceAll('"', '""') + '"'
    : value;
}

function malformed(message: string): never {
  throw new PostgresError(message, { code: '22P04' });
}

// Track delimiters as bytes. A protocol chunk can end in the middle of a
// multibyte character, an escaped quote, or the CRLF between records.
function decoder(csv: boolean, codec: PostgresTextCodec) {
  let row: (string | null)[] = [],
    field = '';
  let quoted = false,
    closed = false,
    escape = false,
    cr = false;
  function endField() {
    if (csv ? !field && !closed : field === '\\N') row.push(null);
    else {
      const raw = csv
        ? field
        : field.replace(/\\([0-7]{1,3}|x[0-9a-fA-F]{1,2}|[\s\S])/g, (_, c: string) =>
            c.length === 1 && !/[0-7]/.test(c)
              ? (escapes[c] ?? c)
              : String.fromCharCode(c[0] === 'x' ? parseInt(c.slice(1), 16) : parseInt(c, 8)),
          );
      const bytes = Buffer.from(raw, 'latin1');
      if (bytes.includes(0) || (codec.name === 'UTF8' && !isUtf8(bytes)))
        throw new PostgresError('Invalid byte sequence in COPY input', { code: '22021' });
      row.push(codec.decode(bytes));
    }
    field = '';
    closed = false;
  }
  return function* read(chunk?: Buffer) {
    if (!chunk) {
      if (quoted || escape) malformed('Unterminated COPY field');
      if (field || row.length || closed) {
        endField();
        yield row;
      }
      return;
    }
    for (const c of chunk.toString('latin1')) {
      if (cr) {
        cr = false;
        if (c === '\n') continue;
      }
      if (escape) {
        field += c;
        escape = false;
        continue;
      }
      if (csv && c === '"') {
        if (quoted) {
          quoted = false;
          closed = true;
        } else {
          if (closed) field += '"';
          else if (field) malformed('Unexpected quote in COPY field');
          closed = false;
          quoted = true;
        }
      } else if (quoted) field += c;
      else if (c === (csv ? ',' : '\t')) endField();
      else if (c === '\n' || c === '\r') {
        endField();
        yield row;
        row = [];
        cr = c === '\r';
      } else {
        if (closed) malformed('Unexpected character after a quoted COPY field');
        if (!csv && c === '\\') escape = true;
        field += c;
      }
    }
  };
}

function quote(name: string) {
  return '"' + name.replaceAll('"', '""') + '"';
}

export async function copy(
  session: Connection,
  sql: string,
  codec: PostgresTextCodec,
  text: (value: unknown, type: string) => string,
): Promise<CopyInResult | CopyOutResult | undefined> {
  const options = parse(sql);
  if (!options) return;
  const { table, columns, csv, header } = options;
  const select = 'SELECT ' + (columns?.map(quote).join(',') ?? '*') + ' FROM ' + quote(table);
  if (!options.input) {
    const result = await session.query(select);
    const line = (fields: (string | null)[]) =>
      codec.encode(fields.map((v) => encode(v, csv)).join(csv ? ',' : '\t') + '\n');
    function* source() {
      if (header) yield line(result.columns.map((c) => c.name));
      for (const row of result.values)
        yield line(row.map((v, i) => (v == null ? null : text(v, result.columns[i].type))));
    }
    return {
      copy: 'out',
      source: source(),
      columnFormats: result.columns.map(() => 0),
      commandTag: 'COPY ' + result.rowCount,
    };
  }

  const owned = session.transactionStatus === 'I';
  const read = decoder(csv, codec);
  const pending: (string | null)[][] = [];
  let skip = header,
    count = 0;
  async function abort() {
    if (owned) await session.exec('ROLLBACK');
    else session.failTransaction();
  }
  async function consume(signal: AbortSignal, chunk?: Buffer) {
    async function flush() {
      signal.throwIfAborted();
      count += await session.copyFrom(table, columns, pending);
      pending.length = 0;
    }
    try {
      for (const row of read(chunk)) {
        if (skip) {
          skip = false;
          continue;
        }
        if (row.length !== width) malformed('Expected ' + width + ' COPY fields, received ' + row.length);
        pending.push(row);
        if (pending.length === 512) await flush();
      }
      if (!chunk) {
        if (pending.length) await flush();
        signal.throwIfAborted();
        if (owned) await session.exec('COMMIT');
      }
    } catch (error) {
      if (error instanceof CedarError) throw new PostgresError(error.message, { code: error.code });
      throw error;
    }
  }
  if (owned) await session.exec('BEGIN');
  let width: number;
  try {
    width = (await session.describe(select)).columns.length;
    await session.copyFrom(table, columns, []);
  } catch (error) {
    await abort();
    throw error;
  }
  return {
    copy: 'in',
    columnFormats: Array(width).fill(0),
    abort,
    write: (chunk, signal) => consume(signal, chunk),
    async finish(signal) {
      await consume(signal);
      return 'COPY ' + count;
    },
  };
}
