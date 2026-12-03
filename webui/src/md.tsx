// Minimal, safe Markdown-ish renderer returning React nodes (no dangerouslySetInnerHTML).
// Handles fenced code blocks, inline code, bold, italics and paragraphs/line breaks.
// Good enough for the chat transcript; a fuller renderer can replace it later.
import type { JSX } from "react";

function inline(text: string, keyBase: string): (string | JSX.Element)[] {
  const out: (string | JSX.Element)[] = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|\b(https?:\/\/[^\s)]+)/g;
  let last = 0, m: RegExpExecArray | null, i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${keyBase}-${i++}`;
    if (m[1] !== undefined) out.push(<code key={k}>{m[1]}</code>);
    else if (m[2] !== undefined) out.push(<strong key={k}>{m[2]}</strong>);
    else if (m[3] !== undefined) out.push(<em key={k}>{m[3]}</em>);
    else if (m[4] !== undefined) out.push(<a key={k} href={m[4]} target="_blank" rel="noreferrer">{m[4]}</a>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text }: { text: string }) {
  const blocks: JSX.Element[] = [];
  const parts = text.split(/```/);
  parts.forEach((part, pi) => {
    if (pi % 2 === 1) {
      // fenced code block; first line may be a language tag
      const nl = part.indexOf("\n");
      const code = nl >= 0 ? part.slice(nl + 1) : part;
      blocks.push(<pre key={`c${pi}`}><code>{code.replace(/\n$/, "")}</code></pre>);
      return;
    }
    part.split(/\n{2,}/).forEach((para, pj) => {
      const t = para.trim();
      if (!t) return;
      const lines = t.split("\n");
      blocks.push(
        <p key={`p${pi}-${pj}`}>
          {lines.map((ln, li) => (
            <span key={li}>
              {inline(ln, `${pi}-${pj}-${li}`)}
              {li < lines.length - 1 ? <br /> : null}
            </span>
          ))}
        </p>
      );
    });
  });
  return <div className="md">{blocks}</div>;
}
