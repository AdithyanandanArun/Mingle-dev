export interface TerminalSearchLine { text: string; isWrapped: boolean; columns?: number[]; cellWidths?: number[] }
export interface TerminalMatch { row: number; column: number; length: number }
export const MAX_TERMINAL_MATCHES = 5000;

/** Find literal matches in terminal scrollback, joining only rows xterm wrapped visually. */
export function findTerminalMatches(lines: readonly TerminalSearchLine[], query: string, bufferColumns = 80): TerminalMatch[] {
  if (!query) return [];
  const groups: { text: string; rows: number[]; columns: number[]; widths: number[] }[] = [];
  for (let row = 0; row < lines.length; row += 1) {
    const line = lines[row]!;
    const current = line.isWrapped && groups.length ? groups[groups.length - 1]! : { text: '', rows: [], columns: [], widths: [] };
    if (current !== groups[groups.length - 1]) groups.push(current);
    current.text += line.text;
    for (let i = 0; i < line.text.length; i += 1) {
      current.rows.push(row);
      current.columns.push(line.columns?.[i] ?? i);
      current.widths.push(line.cellWidths?.[i] ?? 1);
    }
  }
  const matches: TerminalMatch[] = [];
  for (const group of groups) {
    const expression = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
    let match: RegExpExecArray | null;
    while (matches.length < MAX_TERMINAL_MATCHES && (match = expression.exec(group.text))) {
      const at = match.index;
      const end = at + match[0].length - 1;
      const row = group.rows[at]!;
      const column = group.columns[at]!;
      const endRow = group.rows[end]!;
      const endColumn = group.columns[end]!;
      const length = (endRow - row) * bufferColumns + endColumn - column + group.widths[end]!;
      matches.push({ row, column, length });
    }
    if (matches.length >= MAX_TERMINAL_MATCHES) break;
  }
  return matches;
}
