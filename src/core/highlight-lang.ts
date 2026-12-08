/**
 * 代码高亮器的语言定义、关键字表、语言检测与 Token 合并辅助（纯数据与纯函数）。
 */
import { baseName, fileExt } from "./format.ts";

export type LanguageId =
  | "ts"
  | "json"
  | "css"
  | "html"
  | "md"
  | "sh"
  | "py"
  | "rust"
  | "go"
  | "yaml"
  | "toml"
  | "sql"
  | "c"
  | "diff"
  | "plain";

export type TokenType =
  | "plain"
  | "kw"
  | "str"
  | "num"
  | "com"
  | "type"
  | "fn"
  | "prop"
  | "tag"
  | "op";

export interface Token {
  type: TokenType;
  text: string;
}

export type LineState = 0 | 1; // 0 = normal, 1 = inside /* ... */ or <!-- ... --> block comment

const EXT_LANG: Record<string, LanguageId> = {
  ".ts": "ts",
  ".tsx": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".js": "ts",
  ".jsx": "ts",
  ".mjs": "ts",
  ".cjs": "ts",
  ".json": "json",
  ".jsonc": "json",
  ".css": "css",
  ".scss": "css",
  ".less": "css",
  ".html": "html",
  ".htm": "html",
  ".xml": "html",
  ".svg": "html",
  ".md": "md",
  ".mdx": "md",
  ".markdown": "md",
  ".sh": "sh",
  ".bash": "sh",
  ".zsh": "sh",
  ".py": "py",
  ".rs": "rust",
  ".go": "go",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
  ".sql": "sql",
  ".c": "c",
  ".h": "c",
  ".cc": "c",
  ".cpp": "c",
  ".hpp": "c",
  ".java": "c",
  ".swift": "c",
  ".kt": "c",
  ".diff": "diff",
  ".patch": "diff",
};

export const KEYWORDS: Partial<Record<LanguageId, ReadonlySet<string>>> = {
  ts: new Set([
    "import", "export", "from", "default", "as", "type", "interface", "enum", "class",
    "extends", "implements", "function", "const", "let", "var", "return", "if", "else",
    "for", "while", "do", "switch", "case", "break", "continue", "try", "catch", "finally",
    "throw", "new", "typeof", "instanceof", "in", "of", "async", "await", "yield",
    "public", "private", "protected", "readonly", "static", "abstract", "override",
    "true", "false", "null", "undefined", "void", "this", "super", "satisfies", "keyof",
  ]),
  py: new Set([
    "import", "from", "as", "def", "class", "return", "if", "elif", "else", "for", "while",
    "in", "not", "and", "or", "is", "with", "try", "except", "finally", "raise", "pass",
    "break", "continue", "lambda", "yield", "async", "await", "True", "False", "None", "self",
  ]),
  rust: new Set([
    "use", "mod", "pub", "fn", "let", "mut", "const", "static", "struct", "enum", "trait",
    "impl", "for", "in", "if", "else", "match", "loop", "while", "return", "break", "continue",
    "async", "await", "where", "type", "as", "ref", "move", "self", "Self", "true", "false",
  ]),
  go: new Set([
    "package", "import", "func", "var", "const", "type", "struct", "interface", "map", "chan",
    "return", "if", "else", "for", "range", "switch", "case", "default", "break", "continue",
    "go", "defer", "select", "true", "false", "nil", "iota",
  ]),
  sh: new Set([
    "if", "then", "else", "elif", "fi", "for", "do", "done", "while", "case", "esac",
    "function", "in", "local", "export", "return", "exit", "set", "unset", "true", "false",
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "JOIN", "LEFT", "RIGHT", "INNER", "ON", "AS", "GROUP", "BY",
    "ORDER", "ASC", "DESC", "LIMIT", "OFFSET", "INSERT", "INTO", "VALUES", "UPDATE", "SET",
    "DELETE", "CREATE", "TABLE", "INDEX", "DROP", "ALTER", "AND", "OR", "NOT", "NULL", "IS",
    "select", "from", "where", "join", "left", "right", "inner", "on", "as", "group", "by",
    "order", "asc", "desc", "limit", "offset", "insert", "into", "values", "update", "set",
    "delete", "create", "table", "index", "drop", "alter", "and", "or", "not", "null", "is",
  ]),
  c: new Set([
    "include", "define", "if", "else", "for", "while", "do", "switch", "case", "default",
    "break", "continue", "return", "struct", "enum", "class", "public", "private", "protected",
    "const", "static", "void", "int", "long", "short", "char", "float", "double", "bool",
    "auto", "new", "delete", "true", "false", "nullptr", "null", "this", "final", "override",
  ]),
};

export function detectLanguage(filePath: string): LanguageId {
  const name = baseName(filePath).toLowerCase();
  if (name === "makefile" || name === "dockerfile") return "sh";
  if (name === ".gitignore" || name === ".env" || name.startsWith(".env.")) return "sh";
  return EXT_LANG[fileExt(filePath)] ?? "plain";
}

const FENCE_LANG: Record<string, LanguageId> = {
  ts: "ts", tsx: "ts", typescript: "ts", js: "ts", jsx: "ts", javascript: "ts", mjs: "ts", cjs: "ts",
  json: "json", jsonc: "json", css: "css", scss: "css", less: "css",
  html: "html", xml: "html", svg: "html", md: "md", mdx: "md", markdown: "md",
  sh: "sh", bash: "sh", zsh: "sh", shell: "sh", py: "py", python: "py",
  rs: "rust", rust: "rust", go: "go", golang: "go", yml: "yaml", yaml: "yaml",
  toml: "toml", sql: "sql", c: "c", cpp: "c", "c++": "c", java: "c", swift: "c", kt: "c",
  diff: "diff", patch: "diff",
};

export function resolveFenceLanguage(lang: string): LanguageId {
  return FENCE_LANG[lang.trim().toLowerCase()] ?? "plain";
}

export function usesCBlockComments(lang: LanguageId): boolean {
  return (
    lang === "ts" ||
    lang === "css" ||
    lang === "rust" ||
    lang === "go" ||
    lang === "c" ||
    lang === "json"
  );
}

export function pushToken(out: Token[], type: TokenType, text: string): void {
  if (!text) return;
  const prev = out[out.length - 1];
  if (prev && prev.type === type) {
    prev.text += text;
  } else {
    out.push({ type, text });
  }
}
