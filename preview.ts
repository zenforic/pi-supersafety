/**
 * Tool-agnostic helpers for describing tool calls supersafety knows nothing
 * about (codemode, web_search, web_fetch, ask_user_question, MCP tools, tools
 * registered by other extensions, …).
 */

/** Keys worth showing in an approval dialog, in priority order. */
const PRIMARY_KEYS = [
  "command",
  "code",
  "script",
  "path",
  "paths",
  "file",
  "files",
  "url",
  "urls",
  "query",
  "pattern",
  "questions",
  "question",
  "prompt",
  "message",
  "text",
  "target",
  "namespace",
  "provider",
  "model",
  "name",
  "server",
  "timeout",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Compact label for a nested record, so previews stay readable. */
function pickLabel(record: Record<string, unknown>): string | undefined {
  for (const key of ["question", "label", "name", "title", "text", "path", "command", "url", "code"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

/** Best-effort one-line rendering of an arbitrary value. */
function renderValue(value: unknown, maxChars: number): string {
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else if (Array.isArray(value)) {
    text = value.map((v) => renderValue(v, 80)).join(", ");
  } else if (isRecord(value)) {
    text = pickLabel(value) ?? JSON.stringify(value);
  } else {
    text = String(value);
  }
  text = text.replace(/\s+/g, " ").trim();
  // Multi-line code (codemode scripts) collapses to its first meaningful lines
  if (text.length > maxChars) text = text.slice(0, maxChars).trimEnd() + " …";
  return text;
}

/**
 * Build the preview lines shown in the approval dialog for an unknown tool.
 * Never throws: anything unexpected falls back to a JSON dump.
 */
export function summarizeToolInput(
  toolName: string,
  input: unknown,
  maxChars = 400,
  maxKeys = 5,
): string[] {
  if (maxChars <= 0) return [`  (${toolName})`];
  if (!isRecord(input)) {
    return [`  ${renderValue(input, maxChars)}`];
  }

  const lines: string[] = [];
  const used = new Set<string>();

  for (const key of PRIMARY_KEYS) {
    if (lines.length >= maxKeys) break;
    if (!(key in input)) continue;
    const value = (input as Record<string, unknown>)[key];
    if (value === undefined || value === null || value === "") continue;
    used.add(key);
    lines.push(`  ${key}: ${renderValue(value, maxChars)}`);
  }

  // Remaining keys (rendered compactly), so nothing important is hidden by the whitelist
  for (const [key, value] of Object.entries(input)) {
    if (lines.length >= maxKeys) break;
    if (used.has(key)) continue;
    if (value === undefined || value === null || value === "") continue;
    lines.push(`  ${key}: ${renderValue(value, maxChars)}`);
  }

  if (lines.length === 0) {
    const dumped = renderValue(input, maxChars);
    lines.push(`  ${dumped === "{}" ? "(no arguments)" : dumped}`);
  }
  return lines;
}

/**
 * Where does this tool most likely come from? Used as the dialog subtitle tag.
 * Deliberately generic: unknown names are labelled "extension tool".
 */
export function describeToolSource(toolName: string): string {
  if (toolName.startsWith("mcp__")) {
    const parts = toolName.split("__");
    const server = parts[1];
    return server ? `MCP tool · ${server}` : "MCP tool";
  }
  if (toolName.includes("__")) {
    const ns = toolName.split("__")[1];
    return ns ? `namespaced tool · ${ns}` : "namespaced tool";
  }
  const KNOWN: Record<string, string> = {
    codemode: "built-in tool",
    tool_search: "built-in tool",
    web_search: "extension tool",
    web_fetch: "extension tool",
    ask_user_question: "extension tool",
  };
  return KNOWN[toolName] ?? "extension tool";
}

/**
 * Collect path-like arguments from a tool input object.
 * Looks at `path`, `paths`, `file`, `files`, `notebook_path` and any key whose
 * name contains "path" or "file" and holds string value(s).
 */
export function extractPaths(input: unknown): string[] {
  if (!isRecord(input)) return [];
  const paths: string[] = [];

  const push = (value: unknown) => {
    if (typeof value === "string" && value.trim()) paths.push(value);
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.trim()) paths.push(item);
      }
    }
  };

  for (const [key, value] of Object.entries(input)) {
    if (/path|file/i.test(key)) push(value);
  }
  return paths;
}
