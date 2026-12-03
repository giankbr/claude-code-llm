// Minimal, safe Markdown renderer returning React nodes (no dangerouslySetInnerHTML).
// Handles fenced/indented code, inline code/bold/italic/strikethrough/links,
// headings, unordered + ordered lists, GFM tables, blockquotes, and horizontal rules.
import type { JSX } from "react";

function inline(text: string, keyBase: string): (string | JSX.Element)[] {
  const out: (string | JSX.Element)[] = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|_([^_]+)_|~~([^~]+)~~|\[([^\]]+)\]\(([^)]+)\)|\b(https?:\/\/[^\s)]+)/g;
  let last = 0, m: RegExpExecArray | null, i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${keyBase}-${i++}`;
    if (m[1] !== undefined) out.push(<code key={k}>{m[1]}</code>);
    else if (m[2] !== undefined || m[3] !== undefined) out.push(<strong key={k}>{m[2] ?? m[3]}</strong>);
    else if (m[4] !== undefined || m[5] !== undefined) out.push(<em key={k}>{m[4] ?? m[5]}</em>);
    else if (m[6] !== undefined) out.push(<s key={k}>{m[6]}</s>);
    else if (m[7] !== undefined) out.push(<a key={k} href={m[8]} target="_blank" rel="noreferrer">{m[7]}</a>);
    else if (m[9] !== undefined) out.push(<a key={k} href={m[9]} target="_blank" rel="noreferrer">{m[9]}</a>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const splitRow = (ln: string) => ln.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
const isTableSep = (ln: string) => /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)+\|?\s*$/.test(ln);

export function Markdown({ text }: { text: string }) {
  const blocks: JSX.Element[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0, key = 0;
  const k = () => `b${key++}`;

  while (i < lines.length) {
    const line = lines[i];
    const t = line.trim();

    // blank
    if (!t) { i++; continue; }

    // fenced code block
    const fence = /^```(\w*)/.exec(t);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) { body.push(lines[i]); i++; }
      i++; // closing fence
      blocks.push(<pre key={k()}><code>{body.join("\n")}</code></pre>);
      continue;
    }

    // heading
    const h = /^(#{1,6})\s+(.*)$/.exec(t);
    if (h) {
      const level = h[1].length;
      const Tag = (`h${Math.min(level + 1, 6)}`) as keyof JSX.IntrinsicElements;
      blocks.push(<Tag key={k()}>{inline(h[2], k())}</Tag>);
      i++;
      continue;
    }

    // horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { blocks.push(<hr key={k()} />); i++; continue; }

    // table: header row + separator row
    if (t.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const header = splitRow(t);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) { rows.push(splitRow(lines[i])); i++; }
      blocks.push(
        <div className="md-table-wrap" key={k()}>
          <table className="md-table">
            <thead><tr>{header.map((c, ci) => <th key={ci}>{inline(c, k())}</th>)}</tr></thead>
            <tbody>{rows.map((r, ri) => <tr key={ri}>{header.map((_, ci) => <td key={ci}>{inline(r[ci] ?? "", k())}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
      continue;
    }

    // blockquote
    if (/^>\s?/.test(t)) {
      const body: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) { body.push(lines[i].trim().replace(/^>\s?/, "")); i++; }
      blocks.push(<blockquote key={k()}>{inline(body.join(" "), k())}</blockquote>);
      continue;
    }

    // list (unordered or ordered)
    const listM = /^([-*+]|\d+[.)])\s+/.exec(t);
    if (listM) {
      const ordered = /\d/.test(listM[1]);
      const items: JSX.Element[] = [];
      while (i < lines.length) {
        const lt = lines[i].trim();
        const im = /^([-*+]|\d+[.)])\s+(.*)$/.exec(lt);
        if (!im) break;
        items.push(<li key={items.length}>{inline(im[2], k())}</li>);
        i++;
      }
      blocks.push(ordered ? <ol key={k()}>{items}</ol> : <ul key={k()}>{items}</ul>);
      continue;
    }

    // paragraph: gather consecutive non-blank, non-structural lines
    const para: string[] = [];
    while (i < lines.length) {
      const pt = lines[i].trim();
      if (!pt) break;
      if (/^```/.test(pt) || /^#{1,6}\s/.test(pt) || /^(-{3,}|\*{3,}|_{3,})$/.test(pt) || /^>\s?/.test(pt) || /^([-*+]|\d+[.)])\s+/.test(pt)) break;
      if (pt.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) break;
      para.push(pt);
      i++;
    }
    blocks.push(
      <p key={k()}>
        {para.map((ln, li) => (
          <span key={li}>{inline(ln, k())}{li < para.length - 1 ? <br /> : null}</span>
        ))}
      </p>
    );
  }
  return <div className="md">{blocks}</div>;
}
