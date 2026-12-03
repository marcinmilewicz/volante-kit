// A small Markdown renderer for specs and notes: headings, paragraphs, lists, code blocks, tables, quotes and inline
// code/bold/italics/links. It builds React elements (no HTML strings), so nothing in a spec can inject markup.
import type { ReactNode } from 'react';

function inline(text: string, key = 0): ReactNode[] {
  const out: ReactNode[] = [];
  const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\([^)\s]+\))|(\*[^*\s][^*]*\*)/g;
  let last = 0;
  let i = key;
  for (const m of text.matchAll(pattern)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const token = m[0];
    if (m[1]) out.push(<code key={i++}>{token.slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={i++}>{inline(token.slice(2, -2), i * 100)}</strong>);
    else if (m[3]) {
      const label = token.slice(1, token.indexOf(']'));
      const url = token.slice(token.indexOf('(') + 1, -1);
      out.push(/^https?:\/\//.test(url) ? <a key={i++} href={url} target="_blank" rel="noreferrer">{label}</a> : <span key={i++} className="md-link">{label}</span>);
    } else out.push(<em key={i++}>{token.slice(1, -1)}</em>);
    last = at + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Inline({ text }: { text: string }) {
  return <>{inline(text)}</>;
}

const isTableRow = (line: string) => /^\s*\|.*\|\s*$/.test(line);
const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

export function Markdown({ text, idPrefix = '' }: { text: string; idPrefix?: string }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let k = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = line.match(/^\s*(```|~~~)(.*)$/);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith(fence[1] ?? '```')) body.push(lines[i++] ?? '');
      i++;
      blocks.push(<pre key={k++} className="md-code"><code>{body.join('\n')}</code></pre>);
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = Math.min((heading[1] ?? '#').length + 1, 6);
      const content = heading[2] ?? '';
      const id = content.match(/^(T\d+-[A-Za-z0-9]+)\b/)?.[1];
      const props = { key: k++, id: id ? `${idPrefix}${id}` : undefined, className: `md-h md-h${level - 1}` };
      const children = inline(content);
      blocks.push(level === 2 ? <h2 {...props}>{children}</h2> : level === 3 ? <h3 {...props}>{children}</h3> : level === 4 ? <h4 {...props}>{children}</h4> : <h5 {...props}>{children}</h5>);
      i++;
      continue;
    }
    if (isTableRow(line) && isTableRow(lines[i + 1] ?? '') && /^[\s|:-]+$/.test(lines[i + 1] ?? '')) {
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && isTableRow(lines[i] ?? '')) rows.push(cells(lines[i++] ?? ''));
      blocks.push(
        <div key={k++} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>{head.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>{r.map((c, j) => <td key={j}>{inline(c)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim()) {
        const l = lines[i] ?? '';
        if (/^\s*([-*]|\d+\.)\s+/.test(l)) items.push(l.replace(/^\s*([-*]|\d+\.)\s+/, ''));
        else if (items.length) items[items.length - 1] += ` ${l.trim()}`;
        i++;
      }
      const children = items.map((item, j) => {
        const box = item.match(/^\[( |x)\]\s+(.*)$/);
        return box ? <li key={j} className="md-check"><input type="checkbox" checked={box[1] === 'x'} readOnly /> {inline(box[2] ?? '')}</li> : <li key={j}>{inline(item)}</li>;
      });
      blocks.push(ordered ? <ol key={k++}>{children}</ol> : <ul key={k++}>{children}</ul>);
      continue;
    }
    if (line.startsWith('>')) {
      const body: string[] = [];
      while (i < lines.length && (lines[i] ?? '').startsWith('>')) body.push((lines[i++] ?? '').replace(/^>\s?/, ''));
      blocks.push(<blockquote key={k++}>{inline(body.join(' '))}</blockquote>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && (lines[i] ?? '').trim() && !/^(#{1,6}\s|```|~~~|\s*([-*]|\d+\.)\s+|>)/.test(lines[i] ?? '') && !isTableRow(lines[i] ?? '')) para.push(lines[i++] ?? '');
    if (!para.length) {
      blocks.push(<p key={k++}>{inline(line)}</p>);
      i++;
      continue;
    }
    // Specs write fields as "Depends on: ...", "Read: ...", "Scope: ..." on their own lines: keep those breaks.
    const parts: string[][] = [];
    for (const l of para) {
      if (!parts.length || /^[A-Z][A-Za-z ]{0,30}:(\s|$)/.test(l)) parts.push([l]);
      else parts.at(-1)!.push(l);
    }
    blocks.push(
      <p key={k++}>
        {parts.map((p, j) => (
          <span key={j}>
            {j > 0 && <br />}
            {inline(p.join(' '))}
          </span>
        ))}
      </p>,
    );
  }
  return <div className="md">{blocks}</div>;
}

/** The `### <id>` section of a spec, up to the next heading of the same or a higher level. */
export function taskSection(spec: string, id: string): string | null {
  const lines = spec.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^###\\s+${id.replace(/[-]/g, '\\-')}\\b`).test(l));
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !/^#{1,3}\s/.test(lines[end] ?? '')) end++;
  return lines.slice(start + 1, end).join('\n').trim();
}
