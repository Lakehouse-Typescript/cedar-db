import { parse, type Statement, type SelectStatement, type QName } from 'pgsql-ast-parser';
import { CedarError } from './types.js';

export type Command =
  | Statement
  | { type: 'savepoint' | 'release' | 'rollback to'; name: string }
  | { type: 'explain'; statement: Statement; analyze: boolean }
  | { type: 'create as'; name: QName; query: SelectStatement; ifNotExists: boolean };
export interface Parsed {
  statement: Command;
  parameters: number;
}
interface Token {
  text: string;
  start: number;
  end: number;
}
const identifier = /^([a-z_][a-z0-9_$]*|"(?:[^"]|"")+")$/i;
function unquote(name: string) {
  return name[0] === '"' ? name.slice(1, -1).replaceAll('""', '"') : name.toLowerCase();
}
function syntax(message: string): never {
  throw new CedarError('42601', message);
}

// Keep character offsets stable so extensions can be attached to the right AST node,
// even when a query nests several joins or repeats an operator in a string literal.
export function* tokenize(sql: string): Generator<Token[], boolean> {
  let tokens: Token[] = [];
  const pattern =
    /\s+|--[^\n]*|\/\*|\$([a-z_][a-z0-9_]*)?\$|[eE]?'|"|\$\d+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|[a-z_][a-z_$0-9]*|<->|<#>|<=>|<\+>|./isy;
  while (pattern.lastIndex < sql.length) {
    const start = pattern.lastIndex;
    const m = pattern.exec(sql)!;
    const text = m[0];
    if (/^(\s|--)/.test(text)) continue;
    if (text === '/*') {
      let depth = 1;
      for (let i = pattern.lastIndex; depth; i++) {
        if (i >= sql.length) syntax('unterminated block comment');
        if (sql.startsWith('/*', i)) {
          depth++;
          i++;
        } else if (sql.startsWith('*/', i)) {
          depth--;
          i++;
        }
        pattern.lastIndex = i + 1;
      }
      continue;
    }
    if (text === ';') {
      if (tokens.length) yield tokens;
      tokens = [];
      continue;
    }
    if (text.startsWith('$') && text.endsWith('$')) {
      const end = sql.indexOf(text, pattern.lastIndex);
      if (end === -1) syntax('unterminated dollar-quoted string');
      pattern.lastIndex = end + text.length;
    } else if (text.endsWith("'") || text === '"') {
      const quote = text.at(-1);
      let i = pattern.lastIndex;
      while (true) {
        if (i >= sql.length) syntax('unterminated quoted string or identifier');
        if (sql[i] === '\\' && text.length === 2) {
          i += 2;
          continue;
        }
        if (sql[i++] === quote) {
          if (sql[i] !== quote) break;
          i++;
        }
      }
      pattern.lastIndex = i;
    }
    tokens.push({ text: sql.slice(start, pattern.lastIndex), start, end: pattern.lastIndex });
  }
  if (tokens.length) yield tokens;
  return !tokens.length;
}
export function completeSQL(text: string): boolean {
  try {
    const it = tokenize(text);
    let next = it.next();
    while (!next.done) next = it.next();
    return next.value;
  } catch {
    return false;
  }
}

function parseOne(input: string, tokens: Token[]): Parsed {
  const word = (i: number) => tokens[i]?.text.toLowerCase();
  const save =
    word(0) === 'savepoint'
      ? 'savepoint'
      : word(0) === 'release'
        ? 'release'
        : word(0) === 'rollback' && word(1) === 'to'
          ? 'rollback to'
          : null;
  if (save) {
    let i = save === 'rollback to' ? 2 : 1;
    if (save !== 'savepoint' && word(i) === 'savepoint') i++;
    if (i + 1 !== tokens.length || !identifier.test(tokens[i].text)) syntax('expected savepoint name');
    return { statement: { type: save, name: unquote(tokens[i].text) }, parameters: 0 };
  }
  const explain = word(0) === 'explain',
    analyze = explain && word(1) === 'analyze';
  let start = explain ? (analyze ? 2 : 1) : 0;
  let createAs: { name: QName; ifNotExists: boolean } | undefined;
  if (word(start) === 'create' && word(start + 1) === 'table') {
    const opt = word(start + 2) === 'if' && word(start + 3) === 'not' && word(start + 4) === 'exists';
    const n = start + (opt ? 5 : 2);
    if (word(n + 1) === 'as' && identifier.test(tokens[n].text)) {
      createAs = { name: { name: unquote(tokens[n].text) }, ifNotExists: opt };
      start = n + 2;
    }
  }
  if (!tokens[start]) syntax('expected a statement');
  const base = tokens[start].start;
  const asofs = new Set<number>();
  const columns = new Map<number, { name: string }[]>();
  const operators = new Map<number, string>();
  const exponents = new Map<number, number>();
  const strings = new Map<number, string>();
  let defaultValues = false;
  let parameters = 0;
  const text = input.slice(base, tokens.at(-1)!.end).split('');
  const blank = (i: number, j: number) => text.fill(' ', tokens[i].start - base, tokens[j].end - base);
  let previous = base;
  for (let i = start; i < tokens.length; i++) {
    const t = tokens[i];
    // Blanking comments also handles nested block comments in the input.
    if (t.start > previous) text.fill(' ', previous - base, t.start - base);
    previous = t.end;
    if (/^\$\d+$/.test(t.text)) {
      const n = Number(t.text.slice(1));
      if (n < 1 || n > 65535) throw new CedarError('42P02', 'parameter number must be between 1 and 65535');
      parameters = Math.max(parameters, n);
    }
    if (t.text.startsWith('$') && t.text.endsWith('$') && t.text.length >= 4) {
      const size = t.text.indexOf('$', 1) + 1;
      strings.set(t.start - base, t.text.slice(size, -size));
      blank(i, i);
      text[t.start - base] = text[t.end - base - 1] = "'";
    }
    if (/^(?:\d+\.?\d*|\.\d+)e[+-]?\d+$/i.test(t.text)) {
      exponents.set(t.start - base, Number(t.text));
      blank(i, i);
      text.splice(t.start - base, 3, ...'0.0');
    }
    // The base lexer treats -1 as one token even in qty-1. Preserve
    // precedence with '+' and restore subtraction at the recorded position.
    if (
      t.text === '-' &&
      /^[\d.]/.test(word(i + 1)) &&
      i > start &&
      /[\w$"')\]]$/.test(tokens[i - 1].text) &&
      ![
        'select',
        'when',
        'then',
        'else',
        'where',
        'and',
        'or',
        'between',
        'returning',
        'distinct',
        'by',
        'limit',
        'offset',
        'not',
      ].includes(word(i - 1))
    ) {
      operators.set(t.start - base, '-');
      text[t.start - base] = '+';
    }
    if (word(start) === 'insert' && word(i) === 'default' && word(i + 1) === 'values') {
      defaultValues = true;
      blank(i, i + 1);
      text.splice(t.start - base, 12, ...'VALUES(NULL)');
      previous = tokens[++i].end;
      continue;
    }
    if (word(i) === 'is') {
      const negated = word(i + 1) === 'not';
      const next = i + (negated ? 2 : 1);
      if (word(next) === 'distinct' && word(next + 1) === 'from') {
        blank(i, next + 1);
        text[t.start - base] = '=';
        operators.set(t.start - base, negated ? 'is_not_distinct_from' : 'is_distinct_from');
      }
    }
    if (word(i) === 'asof') {
      const j = ['inner', 'left', 'right', 'full'].includes(word(i + 1)) ? i + 2 : i + 1;
      if (word(j) === 'join') {
        blank(i, i);
        asofs.add(tokens[i + 1].start - base);
      }
    }
    if (['<->', '<#>', '<=>', '<+>'].includes(t.text)) {
      operators.set(
        t.start - base,
        (
          {
            '<->': 'l2_distance',
            '<#>': 'negative_inner_product',
            '<=>': 'cosine_distance',
            '<+>': 'l1_distance',
          } as Record<string, string>
        )[t.text],
      );
      text.splice(t.start - base, 3, '|', '|', ' ');
    }
    if (['with', ','].includes(word(i - 1)) && identifier.test(t.text) && word(i + 1) === '(') {
      const names: { name: string }[] = [];
      let j = i + 2;
      while (tokens[j] && identifier.test(tokens[j].text)) {
        names.push({ name: unquote(tokens[j].text) });
        if (word(++j) !== ',') break;
        j++;
      }
      if (names.length && word(j) === ')' && word(j + 1) === 'as' && word(j + 2) === '(') {
        columns.set(t.start - base, names);
        blank(i + 1, j);
      }
    }
  }
  const sql = text.join('');
  let stmt: Statement;
  try {
    const parsed = parse(sql, { locationTracking: true });
    if (parsed.length !== 1) syntax('expected one statement');
    stmt = parsed[0];
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    syntax(msg.split('Instead, I was expecting')[0].trim().slice(0, 500));
  }
  if (defaultValues && stmt.type === 'insert' && stmt.insert.type === 'values') {
    if (stmt.columns || stmt.insert.values.length !== 1) syntax('invalid DEFAULT VALUES clause');
    stmt.insert.values = [[]];
  }
  function visit(node: unknown) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    const obj = node as Record<string, unknown>;
    const loc = obj._location as { start: number; end: number } | undefined;
    if (loc) {
      if (
        (obj.type === 'select' || obj.type === 'union' || obj.type === 'union all') &&
        sql[loc.start] === '('
      )
        obj.parenthesized = true;
      if (obj.join && asofs.has(loc.start)) Object.assign(obj.join, { asof: true });
      if (obj.name && columns.has(loc.start) && typeof obj.name === 'string')
        obj.columns = columns.get(loc.start);
      if (obj.type === 'string' && strings.has(loc.start)) obj.value = strings.get(loc.start);
      if (obj.type === 'numeric') {
        if (exponents.has(loc.start)) obj.value = exponents.get(loc.start);
        if (sql[loc.start] === '-' && exponents.has(loc.start + 1))
          obj.value = -exponents.get(loc.start + 1)!;
      }
      if (obj.type === 'integer' && !Number.isSafeInteger(obj.value)) {
        const literal = sql.slice(loc.start, loc.end).replace(/\s+/g, '');
        if (!/^[+-]?\d+$/.test(literal)) throw new CedarError('22003', 'integer literal out of range');
        obj.value = BigInt(literal);
      }
      if (obj.type === 'binary' && (obj.op === '||' || obj.op === '=' || obj.op === '+') && operators.size) {
        const left = obj.left as { _location: { end: number } };
        const right = obj.right as { _location: { start: number } };
        for (const [pos, op] of operators)
          if (pos >= left._location.end && pos < right._location.start) {
            if (op === '-') {
              obj.op = '-';
              break;
            }
            obj.type = 'call';
            obj.function = { name: op };
            obj.args = [obj.left, obj.right];
            delete obj.left;
            delete obj.right;
            delete obj.op;
            break;
          }
      }
    }
    delete obj._location;
    for (const child of Object.values(obj)) visit(child);
  }
  visit(stmt);
  if (createAs) {
    if (explain || !isSelect(stmt)) syntax('CREATE TABLE AS requires a query');
    return { statement: { type: 'create as', ...createAs, query: stmt }, parameters };
  }
  return { statement: explain ? { type: 'explain', statement: stmt, analyze } : stmt, parameters };
}
export function isSelect(stmt: { type: string }): stmt is SelectStatement {
  return ['select', 'values', 'union', 'union all', 'with', 'with recursive'].includes(stmt.type);
}
export function parseSQL(sql: string): Parsed[] {
  return Array.from(tokenize(sql), (tokens) => parseOne(sql, tokens));
}
