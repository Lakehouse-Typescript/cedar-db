#!/usr/bin/env node
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { CedarDB, type Connection } from './database.js';
import { completeSQL } from './parser.js';
import { startServer } from './server.js';
import { CedarError } from './types.js';

const invokedName = process.argv[1]?.split(/[\\/]/).pop();
const cliName = invokedName === 'cedar-ts' ? invokedName : 'cedar-db';

const help = `Usage: ${cliName} [database | :memory:] [options]
  -c, --command SQL   Execute SQL. Repeat -c and -f in the desired order.
  -f, --file FILE     Read a SQL script. Use - for standard input.
      --json          Print one JSON array per result set.
      --serve         Start a PostgreSQL server on 127.0.0.1 after setup commands.
      --port PORT     Listen on this port (default 5433, 0 picks a free port).
  -h, --help          Show this help.
      --version       Print the installed version.

Example:
  ${cliName} :memory: -c "SELECT 1" --json

The default database runs in memory. Pipe SQL in or start an interactive shell.
Set CEDAR_PASSWORD for SCRAM authentication. The default trusts local clients.`;

function json(value: unknown) {
  return JSON.stringify(value, (_, item) => (typeof item === 'bigint' ? String(item) : item));
}

function report(error: unknown) {
  console.error(
    error instanceof CedarError
      ? `${error.code}: ${error.message}`
      : error instanceof Error
        ? error.message
        : String(error),
  );
}

async function run(session: Connection, sql: string, asJson: boolean) {
  for (const result of await session.queryMany(sql)) {
    if (!result.columns.length) continue;
    if (asJson) console.log(json(result.rows));
    else
      console.table(
        result.rows,
        result.columns.map((column) => column.name),
      );
  }
}

async function shell(session: Connection, asJson: boolean) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let sql = '';
  const prompt = () => {
    rl.setPrompt(sql ? '  ...> ' : 'cedar> ');
    rl.prompt();
  };
  rl.on('SIGINT', () => {
    sql = '';
    console.log();
    prompt();
  });
  prompt();
  try {
    for await (const line of rl) {
      if (!sql && ['.quit', '.exit', '\\q'].includes(line.trim())) break;
      if (!sql && line.trim() === '.help') {
        console.log('End SQL with a semicolon. Ctrl+C clears the buffer. Type .quit to exit.');
      } else {
        sql += line + '\n';
        if (completeSQL(sql)) {
          try {
            await run(session, sql, asJson);
          } catch (error) {
            report(error);
          }
          sql = '';
        }
      }
      prompt();
    }
  } finally {
    rl.close();
  }
}

async function serve(db: CedarDB, port: number) {
  const server = await startServer(db, { port, password: process.env.CEDAR_PASSWORD });
  try {
    await new Promise<void>((resolve) => {
      const stop = () => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        resolve();
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      console.log(`Listening on postgresql://127.0.0.1:${server.port}/cedar`);
    });
  } finally {
    await server.close();
  }
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === '--version') {
    const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
    console.log(version);
    return;
  }
  const { values, positionals, tokens } = parseArgs({
    allowPositionals: true,
    tokens: true,
    options: {
      command: { type: 'string', short: 'c', multiple: true },
      file: { type: 'string', short: 'f', multiple: true },
      json: { type: 'boolean', default: false },
      serve: { type: 'boolean' },
      port: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return console.log(help);
  if (positionals.length > 1) throw new Error('Expected one database path');
  if (values.port !== undefined && !values.serve) throw new Error('--port requires --serve');
  const port = Number(values.port ?? '5433');
  if (!/^\d+$/.test(values.port ?? '5433') || port > 65535)
    throw new Error('Expected a port from 0 to 65535');
  const db = await CedarDB.open(positionals[0] === ':memory:' ? undefined : positionals[0]);
  try {
    const session = db.connect();
    try {
      for (const token of tokens) {
        if (token.kind !== 'option' || token.value === undefined) continue;
        if (token.name === 'command') await run(session, token.value, values.json);
        if (token.name === 'file') {
          const sql = token.value === '-' ? await text(process.stdin) : await readFile(token.value, 'utf8');
          await run(session, sql, values.json);
        }
      }
      if (!values.command && !values.file && !values.serve) {
        if (process.stdin.isTTY) await shell(session, values.json);
        else await run(session, await text(process.stdin), values.json);
      }
    } finally {
      await session.close();
    }
    if (values.serve) await serve(db, port);
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  if (error instanceof Error && 'code' in error && error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    error.message =
      error.message.split('. To specify a positional argument')[0] + `\nRun ${cliName} --help for usage.`;
  }
  report(error);
  process.exitCode = 1;
});
