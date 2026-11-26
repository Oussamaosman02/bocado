/**
 * Minimal, safe Markdown → HTML (shared by server and browser).
 * Everything is HTML-escaped first; only a tiny whitelist is re-introduced.
 * Agent output is derived from untrusted reviews, so no raw HTML ever passes through.
 */
export const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const safeUrl = (u: string) => (/^(https:\/\/|\/(?!\/))/i.test(u) ? u : '#');

function inline(s: string): string {
  return esc(s)
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, u) => `<img src="${safeUrl(u)}" alt="${alt}" loading="lazy">`)
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => `<a href="${safeUrl(u)}" target="_blank" rel="noopener">${t}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

/* ---- markdown tables ---- */

/** Split one GFM table row into cells: outer pipes optional, `\|` and pipes inside `code` stay in the cell. */
function splitRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  let code = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === '\\' && t[i + 1] === '|') { cur += '|'; i++; continue; }
    if (ch === '`') code = !code;
    if (ch === '|' && !code) { cells.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

const SEP_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const isRow = (l: string) => l.includes('|') && l.trim().length > 1;

/** Header line + `|---|:--:|` separator → table; wrapped so a wide table scrolls instead of widening the page. */
function table(header: string, sep: string, body: string[]): string {
  const heads = splitRow(header);
  const n = heads.length;
  const align = splitRow(sep).map((c) => (/^:-+:$/.test(c) ? 'center' : /-+:$/.test(c) ? 'right' : /^:-+/.test(c) ? 'left' : ''));
  const attr = (i: number) => (align[i] ? ` style="text-align:${align[i]}"` : '');
  const fit = (cells: string[]) => Array.from({ length: n }, (_, i) => cells[i] ?? ''); // uneven rows: pad / drop extras
  const th = heads.map((c, i) => `<th${attr(i)}>${inline(c)}</th>`).join('');
  const rows = body.map((r) => `<tr>${fit(splitRow(r)).map((c, i) => `<td${attr(i)}>${inline(c)}</td>`).join('')}</tr>`).join('');
  return `<div class="md-table"><table><thead><tr>${th}</tr></thead>${rows ? `<tbody>${rows}</tbody>` : ''}</table></div>`;
}

export function md(src: string): string {
  const out: string[] = [];
  let list: 'ul' | 'ol' | null = null;
  const close = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  const lines = src.replace(/\r/g, '').split('\n');
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li].trimEnd();
    let m: RegExpExecArray | null;
    if (!line.trim()) {
      close();
      continue;
    }
    if (isRow(line) && li + 1 < lines.length && lines[li + 1].includes('|') && SEP_RE.test(lines[li + 1])) {
      close();
      const body: string[] = [];
      let j = li + 2;
      while (j < lines.length && lines[j].trim() && lines[j].includes('|')) body.push(lines[j++]);
      out.push(table(line, lines[li + 1], body));
      li = j - 1;
    } else if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) {
      close();
      const n = Math.min(4, m[1].length + 1);
      out.push(`<h${n}>${inline(m[2])}</h${n}>`);
    } else if ((m = /^\s*[-*•]\s+(.*)$/.exec(line))) {
      if (list !== 'ul') {
        close();
        out.push('<ul>');
        list = 'ul';
      }
      out.push(`<li>${inline(m[1])}</li>`);
    } else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) {
      if (list !== 'ol') {
        close();
        out.push('<ol>');
        list = 'ol';
      }
      out.push(`<li>${inline(m[1])}</li>`);
    } else if (/^>\s?/.test(line)) {
      close();
      out.push(`<blockquote>${inline(line.replace(/^>\s?/, ''))}</blockquote>`);
    } else {
      close();
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  close();
  return out.join('\n');
}
