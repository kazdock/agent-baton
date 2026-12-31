import type { ReactNode } from "react";

const keywords = new Set((
  "as async await break case catch class const continue default def do elif else enum export extends false fn for from func function " +
  "if impl import in interface let match mod mut new nil none null of pass private pub public raise return self static struct " +
  "switch throw trait true try type undefined use var while with yield guard protocol throws " +
  "then fi done echo cd git npm cargo python python3 sudo select where and or not order by group insert into values update " +
  "set delete join on create table limit having distinct left right inner outer asc desc"
).split(" "));

const languages = /^(js|jsx|javascript|ts|tsx|typescript|py|python|rs|rust|swift|sh|shell|bash|zsh|json|ya?ml|toml|css|sql)$/;

// Match quoted strings before interpreting comment markers inside them.
const strings = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/;
const words = /\b\d+(?:\.\d+)?\b|[\w$-]+/;
function tokens(language: string) {
  const comments = /^(py|python|sh|shell|bash|zsh|ya?ml|toml)$/.test(language) ? /#.*/ :
    language === "sql" ? /--.*|\/\*[\s\S]*?\*\// :
    language === "css" ? /#[\da-fA-F]+|\/\*[\s\S]*?\*\// :
    /\/\/.*|\/\*[\s\S]*?\*\//;
  return new RegExp([strings, comments, words].map(pattern => pattern.source).join("|"), "g");
}

export function highlight(code: string, language: string): ReactNode {
  if (code.length > 50000) return code;
  if (language === "diff" || language === "patch") {
    return code.split("\n").map((line, i) => <span key={i}
      className={"diff-line" + (line.startsWith("+") ? " added" : line.startsWith("-") ? " removed" : "")}>{line}</span>);
  }
  if (!languages.test(language)) return code;
  const result: ReactNode[] = [];
  let offset = 0;
  for (const match of code.matchAll(tokens(language))) {
    const word = match[0];
    const i = match.index!;
    const next = code[i + word.length];
    let style;
    if (/^["'`]/.test(word)) style = next === ":" ? "symbol" : "string";
    else if (/^\d/.test(word) || (language === "css" && word.startsWith("#"))) style = "number";
    else if (/^[#/]/.test(word) || (word.startsWith("--") && language === "sql")) style = "comment";
    else if (keywords.has(word.toLowerCase())) style = "keyword";
    else if (next === "(" || next === ":" || next === "=" || /^[A-Z$]/.test(word)) style = "symbol";
    else continue;
    result.push(code.slice(offset, i), <span className={style} key={i}>{word}</span>);
    offset = i + word.length;
  }
  result.push(code.slice(offset));
  return result;
}
