import { tr, language } from "../../../shared/i18n";
import "./markdown.css";
import { createContext, useContext, Fragment, memo, useEffect, useState, type ReactNode } from "react";
import { useMermaid } from "./useMermaid";
import { highlight } from "./highlight";

export type LinkTarget =
  | {
      kind: "url";
      url: string;
      copyValue: string;
      name: string;
      markdown?: string;
    }
  | {
      kind: "file";
      path: string;
      line?: number;
      column?: number;
      endLine?: number;
      copyValue: string;
      name: string;
    };

// In the phone preview, references only copy text. The Mac supplies its own
// menu and clipboard actions without bundling Tauri in the web app.
export const MarkdownActions = createContext<{
  copyText: (value: string) => Promise<void>;
  renderLink?: (target: LinkTarget) => ReactNode;
}>({copyText: value => navigator.clipboard.writeText(value)});

function ReferenceLink({target}: {target: LinkTarget}) {
  const {renderLink} = useContext(MarkdownActions);
  if (renderLink) return renderLink(target);
  return <CopyButton kind={target.kind} value={target.copyValue}>{target.name}</CopyButton>;
}

function CopyButton({value, kind, children}: {
  value: string; kind: "file" | "url" | "code"; children: ReactNode;
}) {
  const {copyText} = useContext(MarkdownActions);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 1500);
    return () => clearTimeout(timer);
  }, [notice]);
  return <button type="button" className={kind} title={kind === "code" ? tr("コードをコピー") : value + tr("（タップでコピー）")}
    onClick={async () => {
      try { await copyText(value); setNotice(tr("コピーしました")); }
      catch { setNotice(tr("コピー失敗")); }
    }} aria-live="polite">{notice || children}</button>;
}

const lineLocSource = "(?:#L\\d+(?:-L?\\d+)?|:\\d+(?::\\d+|-\\d+)?)";
const lineRange = new RegExp(`${lineLocSource}$`, "i");
const lineNumbers = /^(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?::(\d+)|-(\d+))?)$/i;
const fileExt = "(?:tsx?|jsx?|mjs|cjs|json|md|mdx|css|scss|html?|py|rs|toml|ya?ml|sh|zsh|bash|swift|sql|vue|svelte|go|rb|kt|java|c|cc|cpp|h|hpp|txt|svg|lock|map)";
const relPathSource = `(?:(?:\\.{1,2}\\/|\\.[A-Za-z0-9_-]+\\/|[A-Za-z0-9_-]+\\/)(?:[A-Za-z0-9_.-]+\\/)*[A-Za-z0-9_.-]+\\.${fileExt}(?:${lineLocSource})?|[A-Za-z0-9_.-]+\\.${fileExt}${lineLocSource})`;
const codeFilePath = new RegExp(`^(?:\\/(?!\\/)[^\\s*?:]+\\.${fileExt}(?:${lineLocSource})?|${relPathSource})$`, "i");

function parseReference(href: string, label?: string): LinkTarget {
  if (/^https?:\/\//i.test(href)) {
    const name = label || href;
    const markdown = label && label !== href
      ? `[${label.replace(/([[\]\\])/g, "\\$1")}](${href})`
      : undefined;
    return {kind: "url", url: href, copyValue: href, name, markdown};
  }
  const isFileUrl = /^file:\/\//i.test(href);
  const isAbs = isFileUrl || href.startsWith("/");
  let path = isFileUrl ? href.slice(7).replace(/^localhost\//i, "/") : href;
  if (isFileUrl && !path.startsWith("/")) path = "//" + path;
  const range = path.match(lineRange);
  if (range) path = path.slice(0, range.index);
  try { path = decodeURIComponent(path); } catch { /* Keep malformed escapes readable. */ }
  const parsed = range?.[0].match(lineNumbers);
  const line = parsed ? Number(parsed[1] ?? parsed[3]) : undefined;
  const column = parsed?.[4] ? Number(parsed[4]) : undefined;
  const endText = parsed?.[2] ?? parsed?.[5];
  const endLine = endText ? Number(endText) : undefined;
  const suffix = range ? range[0].replace(/^#L/i, ":").replace(/-L/i, "-") : "";
  const parts = path.split("/").filter(Boolean);
  const file = parts.at(-1) || "/";
  const shortPath = !isAbs && parts.length > 1 && parts[0] !== "." && parts[0] !== ".."
    ? parts.slice(-2).join("/")
    : !isAbs && (parts[0] === "." || parts[0] === "..") && parts.length > 2
      ? parts.slice(-2).join("/")
      : file;
  const compact = (isAbs ? file : shortPath) + suffix;
  const labelPath = label?.replace(lineRange, "");
  const descriptive = labelPath && label !== href && labelPath !== file && labelPath !== shortPath
    && !labelPath.endsWith("/" + file);
  // Compact the display only. Keep path and line numbers separate while preserving the original copy notation.
  return {
    kind: "file",
    path,
    line,
    column,
    endLine,
    copyValue: path + (range?.[0] ?? ""),
    name: descriptive ? label + " (" + compact + ")" : compact,
  };
}

// Only recognize copyable destinations. HTML and all other input stay React text.
const inlineToken = new RegExp([
  /\\(?<escaped>[\\`*_[\]~|])/.source,
  /(?<ticks>`{1,3})(?<code>.+?)\k<ticks>/.source,
  `!?\\[(?<label>[^\\[\\]\\n]*)\\]\\((?<href>(?:(?:https?|file):\\/\\/|\\/(?!\\/))(?:[^\\s()]|\\([^()\\s]*\\))+|(?:\\.{1,2}\\/)?(?:[A-Za-z0-9_.-]+\\/)*[A-Za-z0-9_.-]+\\.[A-Za-z][A-Za-z0-9]{0,7}(?:${lineLocSource})?)\\)`,
  /<(?<auto>(?:https?|file):\/\/[^\s<>]+)>/.source,
  /(?<bare>(?:https?|file):\/\/[^\s<>`*、。（）「」【】]+)/.source,
  `(?<![A-Za-z0-9_*?:/~.-])(?<relpath>${relPathSource})(?![A-Za-z0-9_/*?~#-]|\\.[A-Za-z0-9_]|:[A-Za-z0-9_])`,
  /(?<mark>\*+|_+|~~)/.source,
].join("|"), "gi");

function trimBareUrl(raw: string) {
  let parens = 0;
  let brackets = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "(") parens++;
    else if (ch === ")") parens--;
    else if (ch === "[") brackets++;
    else if (ch === "]") brackets--;
  }
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (",.;:!?".includes(ch)) {
      end--;
    } else if (ch === ")" && parens < 0) {
      parens++;
      end--;
    } else if (ch === "]" && brackets < 0) {
      brackets++;
      end--;
    } else {
      break;
    }
  }
  return raw.slice(0, end);
}

// Pair delimiters only after escapes, code and links have been tokenized.
function inline(text: string, plain = false): ReactNode {
  const stack: {mark: string; start: number; parent: ReactNode[]}[] = [];
  let parts: ReactNode[] = [];
  let offset = 0;
  for (const match of text.matchAll(inlineToken)) {
    const {escaped, code, label, href, auto, bare, relpath, mark} = match.groups!;
    const start = match.index!;
    parts.push(text.slice(offset, start));
    offset = start + match[0].length;
    if (escaped) parts.push(escaped);
    else if (code) {
      const trimmed = code.trim();
      if (!plain && codeFilePath.test(trimmed)) {
        const ref = parseReference(trimmed);
        parts.push(<ReferenceLink key={start} target={ref}/>);
      } else {
        parts.push(plain ? code : <code key={start}>{code}</code>);
      }
    } else if (mark) {
      const before = text[start - 1] ?? "";
      const after = text[offset] ?? "";
      const underscore = mark.startsWith("_");
      const glob = mark.startsWith("*") && (before === "/" ||
        ((!before || /\s/.test(before)) && (after === "/" || (mark === "*" && after === "."))));
      const index = stack.findLastIndex(entry => entry.mark === mark);
      if (index >= 0 && start > stack[index].start + mark.length && !glob && !(underscore && /\w/.test(after))) {
        // Literal inner markers (e.g. _private) must not hide an outer closing pair.
        while (stack.length > index + 1) {
          const inner = stack.pop()!;
          parts = inner.parent.concat(inner.mark, parts);
        }
        const open = stack.pop()!;
        const Tag = mark === "~~" ? "del" : mark.length === 2 ? "strong" : "em";
        const last = parts.at(-1);
        if (typeof last === "string") parts[parts.length - 1] = last.trimEnd();
        const content = plain ? parts.join("") : <Tag key={open.start}>{parts}</Tag>;
        parts = open.parent;
        parts.push(content);
      } else if (mark.length <= 2 && stack.length < 8 && /\S/.test(after)
        && !(underscore && /\w/.test(before)) && !glob) {
        stack.push({mark, start, parent: parts});
        parts = [];
      } else parts.push(mark);
    } else {
      const target = href || auto || relpath || trimBareUrl(bare);
      if (bare) offset -= bare.length - target.length;
      const ref = parseReference(target, label?.replace(/^`|`$/g, ""));
      parts.push(plain ? ref.name : <ReferenceLink key={start} target={ref}/>);
    }
  }
  parts.push(text.slice(offset));
  for (const {mark, parent} of stack.reverse()) parts = parent.concat(mark, parts);
  return plain ? parts.join("") : parts;
}

const item = /^ {0,3}([-+*]|\d+[.)])\s+(.*)$/;
const heading = /^ {0,3}(#{1,6})\s+(.+)$/;
const fence = /^ {0,3}(`{3,}(?!`)(?!.*`)|~{3,})\s*(\S*)/;
const rule = /^ {0,3}(?:-(?: *-){2,}|\*(?: *\*){2,}|_(?: *_){2,})\s*$/;
const quote = /^ {0,3}> ?/;
const task = /^\[([ xX])\]\s+/;
const codeFoldLines = 15;

export const PromptExcerpt = memo(function PromptExcerpt({text}: {text: string}) {
  return <span>{text.slice(0, 2000).split(/\r?\n/).map(line => {
    if (fence.test(line) || rule.test(line)) return "";
    return inline(line.trim().replace(quote, "").replace(heading, "$2").replace(item, "$2").replace(task, ""), true);
  }).join(" ")}</span>;
});

function CodeBlock({code, language, allowFold}: {code: string; language: string; allowFold: boolean}) {
  const mermaid = language.toLowerCase() === "mermaid";
  const diagram = useMermaid(mermaid ? code : null);
  const [raw, setRaw] = useState(false);
  const [actualSize, setActualSize] = useState(false);
  const [wrap, setWrap] = useState(false);
  const preview = mermaid && diagram !== null && !raw;
  const lineCount = code ? code.split("\n").length : 0;
  const foldable = !preview && allowFold && lineCount >= codeFoldLines;
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const expanded = expandedFor === code;
  const collapsed = foldable && !expanded;
  const label = language
    ? (lineCount > 10 ? tr("{0} · {1}行", language, lineCount) : language)
    : (foldable ? tr("{0}行", lineCount) : "");
  return <div className="code-block" data-collapsed={collapsed || undefined}>
    <div className="code-bar">
      <span>{label}</span>
      {mermaid && diagram !== null && <button type="button" onClick={() => setRaw(!raw)}>
        {raw ? tr("図を表示") : tr("コードを表示")}
      </button>}
      {preview ? diagram && <button type="button" onClick={() => setActualSize(!actualSize)}>
        {actualSize ? tr("幅に合わせる") : tr("原寸表示")}
      </button> : <button type="button" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>{tr("折り返し")}</button>}
      <CopyButton kind="code" value={code}>{tr("コピー")}</CopyButton>
    </div>
    {diagram === null && <div className="diagram-status" role="status">{tr("図を描画できないため、元のコードを表示しています。")}</div>}
    {preview ? diagram
      ? <div className="diagram-scroll">
          <img src={diagram.src} alt={diagram.alt} width={diagram.width} data-fit={!actualSize || undefined}/>
        </div>
      : <div className="diagram-status" role="status">{tr("図を描画中…")}</div>
      : <div className="code-scroll" data-wrap={wrap || undefined}>
          <pre><code>{highlight(code, language.toLowerCase())}</code></pre>
        </div>}
    {foldable && <button type="button" className="code-fold-toggle" aria-expanded={expanded}
      onClick={() => setExpandedFor(prev => prev === code ? null : code)}>
      {collapsed ? tr("▼ コード全文を表示（全{0}行）", lineCount) : tr("▲ コードを折りたたむ")}
    </button>}
  </div>;
}

function cells(line: string) {
  const result = [""];
  // Pipes inside code spans and escaped pipes belong to the current cell.
  for (const [part] of line.trim().replace(/^\||\|$/g, "").matchAll(/\\\||`[^`]+`|[^\\`|]+|./g)) {
    if (part === "|") result.push("");
    else result[result.length - 1] += part;
  }
  return result.map(cell => cell.trim());
}

function tableStart(lines: string[], i: number) {
  const divider = lines[i + 1];
  if (!lines[i].includes("|") || !divider?.includes("|")) return false;
  const columns = cells(divider);
  return columns.length === cells(lines[i]).length && columns.every(c => /^:?-+:?$/.test(c));
}

function blocks(lines: string[], depth = 0, allowCodeFold = true): ReactNode {
  if (depth > 12) return lines.join("\n");
  const nodes: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const key = i;
    const line = lines[i++];
    if (!line.trim()) continue;
    const open = line.match(fence);
    const title = line.match(heading);
    const first = line.match(item);
    if (open) {
      const end = /^ {0,3}(`{3,}|~{3,})\s*$/;
      const start = i;
      while (i < lines.length && !lines[i].match(end)?.[1].startsWith(open[1])) i++;
      const code = lines.slice(start, i).join("\n");
      i++;
      nodes.push(<CodeBlock key={open[2].toLowerCase() === "mermaid" ? `${key}:${code}` : key} code={code} language={open[2]} allowFold={allowCodeFold}/>);
    } else if (title) {
      const Tag = ("h" + title[1].length) as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      nodes.push(<Tag key={key}>{inline(title[2])}</Tag>);
    } else if (rule.test(line)) {
      nodes.push(<hr key={key}/>);
    } else if (quote.test(line)) {
      while (i < lines.length && quote.test(lines[i])) i++;
      const content = lines.slice(key, i).map(s => s.replace(quote, ""));
      const alert = content[0].match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i);
      if (alert) content[0] = content[0].slice(alert[0].length);
      const kind = alert?.[1].toUpperCase();
      nodes.push(<blockquote key={key} data-alert={kind?.toLowerCase()}>{kind && <b>{kind}</b>}{blocks(content, depth + 1, allowCodeFold)}</blockquote>);
    } else if (first) {
      const ordered = /^\d/.test(first[1]);
      const List = ordered ? "ol" : "ul";
      const indent = line.length - line.trimStart().length;
      const entries: ReactNode[] = [];
      i = key;
      while (i < lines.length) {
        const row = lines[i].match(item);
        if (!row || /^\d/.test(row[1]) !== ordered || lines[i].length - lines[i].trimStart().length !== indent || rule.test(lines[i])) break;
        const index = i++;
        const check = row[2].match(task);
        const content = [row[2].replace(task, "")];
        const width = row[0].length - row[2].length;
        while (i < lines.length) {
          if (!lines[i].trim()) { content.push(""); i++; continue; }
          const spaces = lines[i].length - lines[i].trimStart().length;
          if (spaces <= indent) break;
          content.push(lines[i++].slice(Math.min(width, spaces)));
        }
        entries.push(<li key={index} className={check ? "task" : undefined}>
          {check && <input type="checkbox" disabled checked={check[1] !== " "}/>}
          {blocks(content, depth + 1, allowCodeFold)}
        </li>);
      }
      nodes.push(<List key={key} start={ordered ? parseInt(first[1]) : undefined}>{entries}</List>);
    } else if (tableStart(lines, key)) {
      const headers = cells(line);
      const align = cells(lines[i++]).map(c => c.endsWith(":") ? c.startsWith(":") ? "center" : "right" : "left");
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|")) {
        const row = cells(lines[i]);
        if (row.length !== headers.length) break;
        rows.push(row);
        i++;
      }
      nodes.push(<div className="md-table" key={key}><table>
        <thead><tr>{headers.map((cell, j) => <th key={j} align={align[j]}>{inline(cell)}</th>)}</tr></thead>
        <tbody>{rows.map((row, n) => <tr key={n}>{headers.map((_, j) =>
          <td key={j} align={align[j]}>{inline(row[j] ?? "")}</td>)}</tr>)}</tbody>
      </table></div>);
    } else {
      while (i < lines.length && lines[i].trim() && ![fence, heading, rule, quote, item].some(re => re.test(lines[i]))
        && !tableStart(lines, i)) i++;
      nodes.push(<p key={key}>{lines.slice(key, i).map((s, n) =>
        <Fragment key={n}>{n > 0 && <br/>}{inline(s)}</Fragment>)}</p>);
    }
  }
  return nodes;
}

export const MarkdownPreview = memo(function MarkdownPreview({
  text, foldCode = true,
}: {
  text: string; foldCode?: boolean;
}) {
  return <div className="reply-markdown">{blocks(text.split(/\r?\n/), 0, foldCode)}</div>;
});
