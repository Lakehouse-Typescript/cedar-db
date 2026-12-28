import { setting } from './functions.js';
import { definition, mutate, type Outcome } from './mutations.js';
import { isSelect, type Command } from './parser.js';
import { select } from './select.js';
import { CedarError, nameOf, type Context, type Relation, unsupported } from './types.js';

export function outcome(command: string, data: Relation = { columns: [], values: [] }): Outcome {
  return { command, ...data, rowCount: data.values.length };
}

export function execute(stmt: Command, ctx: Context): Outcome {
  const { tx, describe } = ctx;
  if (isSelect(stmt)) return outcome('SELECT', select(stmt, ctx));
  if (stmt.type === 'explain') {
    if (!isSelect(stmt.statement) && !['insert', 'update', 'delete'].includes(stmt.statement.type))
      unsupported('EXPLAIN for ' + stmt.statement.type);
    const plan: string[] = [];
    const result = execute(stmt.statement, { ...ctx, describe: describe || !stmt.analyze, plan });
    if (stmt.analyze) plan.push('Actual rows: ' + result.rowCount);
    return outcome('EXPLAIN', {
      columns: [{ name: 'QUERY PLAN', type: 'text' }],
      values: describe ? [] : plan.map((step) => [step]),
    });
  }
  if (stmt.type === 'show') {
    const name = stmt.variable.name;
    const value = setting(name, ctx);
    return outcome('SHOW', { columns: [{ name, type: 'text' }], values: describe ? [] : [[value]] });
  }
  if (stmt.type === 'create extension' && stmt.extension.name === 'vector')
    return outcome('CREATE EXTENSION');
  if (tx.readOnly && !describe) throw new CedarError('25006', 'current transaction is read-only');
  switch (stmt.type) {
    case 'insert':
    case 'update':
    case 'delete':
      return mutate(stmt, ctx);
    case 'create table':
    case 'create as': {
      const name = nameOf(stmt.name);
      if (stmt.ifNotExists && tx.tables().some((t) => t.name === name)) return outcome('CREATE TABLE');
      if (stmt.type === 'create table') {
        if (ctx.parameterTypes.length)
          throw new CedarError('42P02', 'table definitions cannot reference bound parameters');
        const def = definition(stmt, ctx);
        if (!describe) tx.create(def);
        return outcome('CREATE TABLE');
      }
      const { columns, values } = select(stmt.query, ctx);
      if (!describe) {
        tx.create({
          name,
          columns: columns.map((c) => ({
            ...c,
            type: c.type === 'unknown' ? 'text' : c.type,
            nullable: true,
          })),
          indexes: [],
          foreignKeys: [],
          checks: [],
        });
        for (const row of values) tx.insert(name, row);
      }
      return { ...outcome('SELECT'), rowCount: values.length };
    }
    case 'create index': {
      if (stmt.where || stmt.concurrently || (stmt.using && stmt.using.name !== 'btree'))
        unsupported('partial, concurrent or non-btree index');
      const def = tx.table(nameOf(stmt.table));
      const cols = stmt.expressions.map((e) => {
        if (e.expression.type !== 'ref' || e.opclass || e.collate) unsupported('index expression');
        return e.expression.name;
      });
      const name = stmt.indexName?.name ?? def.name + '_' + cols.join('_') + '_idx';
      if (stmt.ifNotExists && tx.tables().some((t) => t.indexes.some((i) => i.name === name)))
        return outcome('CREATE INDEX');
      if (!describe)
        tx.alter({ ...def, indexes: [...def.indexes, { name, columns: cols, unique: !!stmt.unique }] });
      return outcome('CREATE INDEX');
    }
    case 'drop table':
    case 'drop index': {
      if (stmt.cascade === 'cascade') unsupported('DROP CASCADE');
      if (!describe)
        for (const q of stmt.names) {
          const name = nameOf(q);
          if (stmt.type === 'drop table') {
            if (stmt.ifExists && !tx.tables().some((t) => t.name === name)) continue;
            tx.drop(name);
          } else {
            const def = tx.tables().find((t) => t.indexes.some((i) => i.name === name));
            if (!def) {
              if (stmt.ifExists) continue;
              throw new CedarError('42704', 'index "' + name + '" does not exist');
            }
            if (def.indexes.some((i) => i.name === name && i.constraint))
              throw new CedarError('2BP01', 'index supports a table constraint');
            tx.alter({ ...def, indexes: def.indexes.filter((i) => i.name !== name) });
          }
        }
      return outcome(stmt.type.toUpperCase());
    }
    case 'truncate table':
      if (stmt.cascade === 'cascade' || stmt.identity === 'restart')
        unsupported('TRUNCATE CASCADE or RESTART IDENTITY');
      if (!describe)
        for (const q of stmt.tables) {
          const name = nameOf(q);
          for (const { id } of tx.scan(name)) tx.delete(name, id);
        }
      return outcome('TRUNCATE TABLE');
    default:
      return unsupported(stmt.type);
  }
}
