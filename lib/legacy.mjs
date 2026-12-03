// Readers of the older queue formats (Markdown tables), used only by `volante-kit migrate`. Format 1 (kit 0.1-0.2)
// and format 2 (kit 0.3) kept the queue in a table in stan.md / state.md; format 3 keeps it in state.yaml.

export const TABLE_COLUMNS = ['Id', 'Spec', 'Task', 'Depends on', 'Status', 'Date', 'Commit', 'Note'];

/** Cells of a table row; `|` inside `code` and `\|` do not split cells (that is how agents and importers read them). */
export function splitRow(line) {
  const body = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && !inCode && body[i - 1] !== '\\') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

/** The task table of a state.md / stan.md: { header, headerIndex, rows: [{ line, cells, id, ... }] }. */
export function parseStateTable(text) {
  const lines = text.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => /^\|\s*Id\s*\|/.test(line));
  if (headerIndex === -1) return { header: null, headerIndex, rows: [] };
  const header = splitRow(lines[headerIndex]);
  const rows = [];
  for (let i = headerIndex + 2; i < lines.length && lines[i].trim().startsWith('|'); i += 1) {
    const cells = splitRow(lines[i]);
    const [id, spec, task, deps, status, date, commit] = cells;
    rows.push({ line: i + 1, cells, id, spec, task, deps, status, date, commit });
  }
  return { header, headerIndex, rows };
}
