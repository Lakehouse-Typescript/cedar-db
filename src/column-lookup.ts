import type { ExprRef } from 'pgsql-ast-parser';
import { CedarError, type Column } from './types.js';

export function columnIndex(columns: Column[], ref: ExprRef): number {
  let match = -1;
  for (const [i, col] of columns.entries()) {
    if (
      col.name !== ref.name ||
      (ref.table ? col.table !== ref.table.name || col.unqualifiedOnly : col.qualifiedOnly)
    )
      continue;
    if (match !== -1) throw new CedarError('42702', `column "${ref.name}" is ambiguous`);
    match = i;
  }
  return match;
}
