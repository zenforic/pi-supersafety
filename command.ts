/**
 * Shell command analysis for pi-supersafety
 *
 * Agents frequently run one-liners that chain several commands with `;`,
 * `&&`, `||`, `|`, `&` or plain newlines. Gating such a string as if it were
 * a single command is what made earlier versions miss dangerous commands
 * (`cd out && rm -rf build`, `git add . ; git commit -m "x" && npm run build`).
 *
 * This module splits a command string into segments while respecting quotes,
 * escapes, `$(...)`/`(...)` nesting and redirections, resolves the real
 * command word of every segment (skipping `sudo`, `env FOO=bar`, `xargs`, …)
 * and answers the two questions supersafety needs:
 *
 * - `isDestructiveCommand()`  → does ANY segment look destructive?
 * - `getCommandCategories()`  → which command families are involved, and are
 *   they all known (so "Allow all git commands" really covers the line)?
 */

// ---------------------------------------------------------------------------
// Segment splitting
// ---------------------------------------------------------------------------

/** Shell keywords that appear as "commands" in scripts but are not programs. */
const SHELL_KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "do", "done", "for", "while", "until",
  "case", "esac", "select", "in", "function", "time", "!", "{", "}",
  "begin", "end", "try", "catch", "finally", "return", "exit",
]);

/** Wrappers that precede the real command word. */
const WRAPPER_COMMANDS = new Set([
  "sudo", "doas", "command", "builtin", "env", "nohup", "time", "nice",
  "setsid", "stdbuf", "watch", "xargs", "start", "batch",
]);

function isBlank(text: string): boolean {
  return text.trim().length === 0;
}

function isAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

/**
 * Split a shell command string into individual segments.
 *
 * Splits on unquoted `;`, newline, `&&`, `||`, `|`, `|&` and background `&`.
 * Keeps quoted text, `$(...)`, `(...)` and redirections (`2>&1`, `&>`) intact.
 */
export function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let parenDepth = 0;

  const flush = () => {
    if (!isBlank(current)) segments.push(current.trim());
    current = "";
  };

  const at = (i: number): string => (i >= 0 && i < command.length ? command[i] : "");

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === '"') inDouble = false;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === "$" && at(i + 1) === "(") {
      parenDepth++;
      current += "$(";
      i++;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      current += ch;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
      continue;
    }
    if (parenDepth > 0) {
      current += ch;
      continue;
    }

    // Statement separators
    if (ch === ";" || ch === "\n") {
      flush();
      continue;
    }
    if (ch === "&" && at(i + 1) === "&") {
      flush();
      i++;
      continue;
    }
    if (ch === "|" && (at(i + 1) === "|" || at(i + 1) === "&")) {
      flush();
      i++;
      continue;
    }
    if (ch === "|") {
      flush();
      continue;
    }
    if (ch === "&") {
      // Background operator, unless it is part of a redirection (`2>&1`, `>&2`, `&>file`)
      const prev = at(i - 1);
      const next = at(i + 1);
      const isRedirect = prev === ">" || prev === "<" || next === ">" || next === "<" || /\d/.test(prev);
      if (!isRedirect) {
        flush();
        continue;
      }
    }

    current += ch;
  }
  flush();

  return segments;
}

/** Split a segment into shell words, respecting quotes (good enough for analysis). */
export function splitWords(segment: string): string[] {
  const words: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let parenDepth = 0;
  let started = false;

  const flush = () => {
    if (started) words.push(current);
    current = "";
    started = false;
  };

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];

    if (escaped) {
      current += ch;
      escaped = false;
      started = true;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      started = true;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      else current += ch;
      started = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      started = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      started = true;
      continue;
    }
    if (ch === "$" && segment[i + 1] === "(") {
      parenDepth++;
      current += "$(";
      i++;
      started = true;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
    }
    if (!inSingle && !inDouble && parenDepth === 0 && (ch === " " || ch === "\t" || ch === "\n" || ch === "\r")) {
      flush();
      continue;
    }
    current += ch;
    started = true;
  }
  flush();

  return words;
}

// ---------------------------------------------------------------------------
// Segment analysis
// ---------------------------------------------------------------------------

export interface SegmentInfo {
  /** Raw segment text */
  raw: string;
  /** Resolved program name (lowercased basename, no `.exe`), or undefined when the segment is not a program */
  cmd?: string;
  /** Words following the program name */
  args: string[];
  /** True when the segment starts with `sudo`/`doas` */
  privileged: boolean;
}

/** Normalize a token into a comparable program name (`/usr/bin/GIT.exe` → `git`). */
function normalizeProgram(token: string): string {
  const base = token.split(/[\\/]/).pop() ?? token;
  return base.replace(/\.exe$/i, "").toLowerCase();
}

/**
 * Resolve the program a segment actually executes, skipping leading
 * assignments (`FOO=1 git status`) and wrappers (`sudo`, `env`, `xargs`, …).
 */
export function analyzeSegment(raw: string): SegmentInfo {
  const words = splitWords(raw);
  const info: SegmentInfo = { raw, args: [], privileged: false };

  // A subshell segment like `(cd out && ls)` — analyze its inner text instead.
  let effective = raw.trim();
  if (effective.startsWith("(") && !effective.startsWith("$(")) {
    const inner = effective.replace(/^\(/, "").replace(/\)\s*$/, "");
    const parts = splitCommandSegments(inner);
    return parts.length > 0 ? analyzeSegment(parts[0]) : info;
  }

  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (isAssignment(word)) {
      i++;
      continue;
    }
    const name = normalizeProgram(word);
    if (SHELL_KEYWORDS.has(name)) {
      // `time git status`, `! git status` — skip the keyword and keep looking
      if (name === "time" || name === "!") {
        i++;
        continue;
      }
      return info; // pure keyword segment (`then`, `done`, …)
    }
    if (word === "sudo" || word === "doas") {
      info.privileged = true;
      i++;
      continue;
    }
    if (WRAPPER_COMMANDS.has(name)) {
      // Skip the wrapper plus its own flags, then keep looking for the payload
      i++;
      while (i < words.length && words[i].startsWith("-")) i++;
      continue;
    }
    info.cmd = name;
    info.args = words.slice(i + 1);
    return info;
  }

  return info; // only assignments / wrappers — treat as harmless
}

// ---------------------------------------------------------------------------
// Destructive detection
// ---------------------------------------------------------------------------

const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "ksh", "dash", "fish", "cmd", "powershell", "pwsh", "dot", "source"]);

function hasFlag(args: string[], long: string, short?: RegExp, extraLong: string[] = []): boolean {
  const wanted = [long, ...extraLong].map((s) => s.toLowerCase());
  return args.some((a) => {
    const lower = a.toLowerCase();
    if (wanted.includes(lower)) return true;
    if (lower.startsWith("--")) return false; // long flag that is not one of `wanted`
    if (!short) return false;
    const stripped = a.replace(/^[-/]+/, "");
    if (stripped === a) return false; // not a flag (positional argument)
    // combined short flags: -rf, -fdx, /s /q
    return short.test(stripped.toLowerCase());
  });
}

function rmIsDestructive(args: string[]): boolean {
  // rm -r / -f / -rf / --recursive / --force are all treated as destructive
  return args.some((a) => {
    if (a === "--recursive" || a === "--force") return true;
    if (/^--/.test(a)) return false;
    if (/^-/.test(a)) return /[rRfF]/.test(a);
    return false;
  });
}

function windowsDeleteIsDestructive(args: string[]): boolean {
  return args.some((a) => /^\/[sqrqSQRQ]$/.test(a) || /^-[sqrqSQRQ]$/.test(a));
}

const gitIsDestructive = (args: string[]): boolean => {
  const sub = args.find((a) => !a.startsWith("-"));
  if (!sub) return false;
  const rest = args.slice(args.indexOf(sub));
  switch (sub) {
    case "clean":
      return hasFlag(rest, "--force", /f/) || hasFlag(rest, "-d", /[fdxX]/);
    case "reset":
      return rest.includes("--hard");
    case "push":
    case "pull":
    case "merge":
      return hasFlag(rest, "--force", /f/, ["--force-with-lease"]);
    case "checkout":
    case "restore":
    case "switch":
      return rest.includes(".") || rest.includes("--") || hasFlag(rest, "--ours", /f/);
    case "stash":
      return rest.includes("drop") || rest.includes("clear");
    case "branch":
    case "tag":
      return hasFlag(rest, "-D", /d/) || hasFlag(rest, "--force", /f/);
    case "rebase":
      return true; // history rewrite
    case "gc":
      return hasFlag(rest, "--prune", /p/);
    default:
      return false;
  }
};

interface DestructiveRule {
  name: string;
  test: (info: SegmentInfo) => boolean;
}

function killIsDestructive(args: string[]): boolean {
  if (args.some((a) => /^-(9|KILL|sKILL)$/i.test(a))) return true;
  return args.some((a, idx) => /^-s$/i.test(a) && /^(9|KILL)$/i.test(args[idx + 1] ?? ""));
}

const DESTRUCTIVE_RULES: DestructiveRule[] = [
  { name: "rm", test: (i) => i.cmd === "rm" && rmIsDestructive(i.args) },
  { name: "del", test: (i) => (i.cmd === "del" || i.cmd === "erase") && windowsDeleteIsDestructive(i.args) },
  { name: "rd", test: (i) => (i.cmd === "rd" || i.cmd === "rmdir") && windowsDeleteIsDestructive(i.args) },
  {
    name: "remove-item",
    test: (i) =>
      (i.cmd === "remove-item" || i.cmd === "ri") &&
      (hasFlag(i.args, "-recurse", /r/i) || hasFlag(i.args, "-force", /f/i)),
  },
  { name: "find-delete", test: (i) => i.cmd === "find" && i.args.includes("-delete") },
  { name: "format", test: (i) => i.cmd === "format" || i.cmd === "mkfs" || i.cmd === "diskpart" || i.cmd === "fdisk" },
  { name: "power", test: (i) => ["shutdown", "reboot", "halt", "poweroff"].includes(i.cmd ?? "") },
  { name: "sudo", test: (i) => i.privileged },
  { name: "777", test: (i) => (i.cmd === "chmod" || i.cmd === "chown") && i.args.some((a) => /777|a\+rwx/.test(a)) },
  {
    name: "kill",
    test: (i) =>
      (i.cmd === "kill" && killIsDestructive(i.args)) ||
      (i.cmd === "taskkill" && hasFlag(i.args, "/f", /f/i)) ||
      i.cmd === "pkill" ||
      i.cmd === "killall",
  },
  { name: "dd", test: (i) => i.cmd === "dd" },
  { name: "prune", test: (i) => i.cmd === "prune" || i.args.includes("prune") },
  { name: "git", test: (i) => i.cmd === "git" && gitIsDestructive(i.args) },
  {
    name: "inline-shell",
    // `bash -c "…"`, `cmd /c "…"`, `powershell -Command "…"` hide arbitrary work
    test: (i) =>
      !!i.cmd &&
      SHELL_INTERPRETERS.has(i.cmd) &&
      i.args.some((a) => /^-c$|^-Command$/i.test(a) || /^\/c$/i.test(a)),
  },
  { name: "registry", test: (i) => i.cmd === "reg" && i.args.some((a) => /delete|add/i.test(a)) },
  { name: "make-clean", test: (i) => i.cmd === "make" && i.args.some((a) => /^(clean|distclean)$/.test(a)) },
  { name: "truncate", test: (i) => i.cmd === "truncate" },
  { name: "mv-overwrite", test: (i) => i.cmd === "mv" && hasFlag(i.args, "--force", /f/) },
];

/**
 * Does any segment of the command look destructive?
 *
 * `extraPatterns` are user-supplied regex sources checked against every
 * segment (invalid patterns are ignored).
 */
export function isDestructiveCommand(command: string, extraPatterns: string[] = []): boolean {
  const segments = splitCommandSegments(command);
  const infos = segments.map(analyzeSegment);

  if (infos.some((info) => DESTRUCTIVE_RULES.some((rule) => rule.test(info)))) return true;

  for (const source of extraPatterns) {
    let re: RegExp;
    try {
      re = new RegExp(source, "i");
    } catch {
      continue;
    }
    if (segments.some((segment) => re.test(segment))) return true;
  }

  return false;
}

/** Human-readable reason for a destructive hit (used in approval dialogs). */
export function describeDestructive(command: string, extraPatterns: string[] = []): string | undefined {
  for (const segment of splitCommandSegments(command)) {
    const info = analyzeSegment(segment);
    const rule = DESTRUCTIVE_RULES.find((r) => r.test(info));
    if (rule) {
      const cmd = info.cmd ?? segment.trim();
      // Avoid the redundant "rm (rm)" when the rule is named after the program.
      return rule.name === cmd ? `destructive: ${rule.name}` : `destructive: ${rule.name} (${cmd})`;
    }
  }
  for (const source of extraPatterns) {
    try {
      const re = new RegExp(source, "i");
      const hit = splitCommandSegments(command).find((s) => re.test(s));
      if (hit) return `destructive: matched /${source}/`;
    } catch {
      /* ignore invalid pattern */
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Command categories (session auto-approval)
// ---------------------------------------------------------------------------

/**
 * Command families that are generally safe to run repeatedly and can be
 * auto-approved for the rest of a session.
 */
export const KNOWN_CATEGORIES = new Set([
  // version control
  "git",
  "gh",
  "glab",
  "svn",
  "hg",
  "jj",
  // package managers / runtimes
  "npm",
  "npx",
  "yarn",
  "pnpm",
  "bun",
  "deno",
  "pip",
  "pip3",
  "uv",
  "poetry",
  "cargo",
  "rustc",
  "composer",
  "apt",
  "apt-get",
  "brew",
  "choco",
  "winget",
  // containers / build
  "docker",
  "docker-compose",
  "podman",
  "kubectl",
  "helm",
  "go",
  "gradle",
  "gradlew",
  "mvn",
  "make",
  "cmake",
  "dotnet",
  "msbuild",
  "ninja",
  // mobile / frameworks
  "flutter",
  "dart",
  "vite",
  "webpack",
  "next",
  "nuxt",
  "astro",
  "expo",
  "ionic",
  "react-native",
  // common read-only / utility commands
  "ls",
  "ll",
  "dir",
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "type",
  "get-content",
  "echo",
  "printf",
  "pwd",
  "cd",
  "find",
  "grep",
  "rg",
  "ag",
  "fd",
  "wc",
  "sort",
  "uniq",
  "cut",
  "awk",
  "sed",
  "jq",
  "tree",
  "which",
  "where",
  "stat",
  "file",
  "df",
  "du",
  "lsblk",
  "uname",
  "hostname",
  "whoami",
  "id",
  "date",
  "cal",
  "env",
  "printenv",
  "set",
  "ver",
  "systeminfo",
  "tasklist",
  "ps",
  "netstat",
  "ip",
  "ping",
  "nslookup",
  "dig",
  "curl",
  "wget",
  "open",
  "start",
  "xdg-open",
  "code",
  "cursor",
  "code-insiders",
  "nvim",
  "vim",
  "nano",
  "notepad",
  "notepad++",
  "node",
  "python",
  "python3",
  "ruby",
  "php",
  "java",
  "javac",
  "psql",
  "mysql",
  "sqlite3",
  "mongosh",
  "redis-cli",
  "tsc",
  "tsx",
  "eslint",
  "prettier",
  "biome",
  "jest",
  "vitest",
  "playwright",
  "cypress",
  "turbo",
  "nx",
  "pi",
  // shell built-ins and everyday file utilities (safe to auto-approve by family)
  "true",
  "false",
  "test",
  "[",
  "[[",
  "sleep",
  "export",
  "unset",
  "alias",
  "source",
  "ulimit",
  "umask",
  "history",
  "tee",
  "xargs",
  "yes",
  "seq",
  "tr",
  "mkdir",
  "rm",
  "cp",
  "mv",
  "touch",
  "ln",
  // Windows file-operation equivalents (destructive variants are still flagged)
  "del",
  "erase",
  "rd",
  "rmdir",
  "copy",
  "move",
  "md",
  "tar",
  "zip",
  "unzip",
  "gzip",
  "gunzip",
  "diff",
  "cmp",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "md5sum",
  "sha256sum",
]);

/** Categories that keep their lowercase spelling in dialog labels. */
const LOWERCASE_CATEGORIES = new Set([
  "npm", "npx", "yarn", "pnpm", "pip", "pip3", "mvn", "go", "cd", "ls", "wc", "jq", "ps",
  "rm", "cp", "mv", "del", "rd", "md",
]);

export function formatCategory(name: string): string {
  if (LOWERCASE_CATEGORIES.has(name)) return name;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export interface CategoryAnalysis {
  /** Distinct known categories referenced by the command (lowercase names) */
  categories: string[];
  /** Segment command names that are not a known category (empty = fully covered) */
  unknown: string[];
  /** True when every executable segment maps to a known category */
  fullyKnown: boolean;
}

/**
 * Analyse every segment of a (possibly chained) command.
 *
 * Auto-approval must only kick in when *all* segments are covered: approving
 * "git" should not silently approve `git status && rm -rf out`.
 */
export function getCommandCategories(command: string): CategoryAnalysis {
  const categories: string[] = [];
  const unknown: string[] = [];

  for (const segment of splitCommandSegments(command)) {
    const info = analyzeSegment(segment);
    if (!info.cmd) continue; // keyword/assignment-only segment
    if (KNOWN_CATEGORIES.has(info.cmd)) {
      if (!categories.includes(info.cmd)) categories.push(info.cmd);
      continue;
    }
    if (!unknown.includes(info.cmd)) unknown.push(info.cmd);
  }

  return { categories, unknown, fullyKnown: categories.length > 0 && unknown.length === 0 };
}

/**
 * Primary (first) category of a command, or undefined.
 * Kept for backwards compatibility with the 1.0 helper.
 */
export function detectCommandCategory(command: string): string | undefined {
  const { categories } = getCommandCategories(command);
  return categories[0] ? formatCategory(categories[0]) : undefined;
}

/**
 * Does the command only use categories that were auto-approved?
 * Destructive segments always require a prompt.
 */
export function isAutoApproved(command: string, autoApproved: Set<string>, extraPatterns: string[] = []): boolean {
  if (isDestructiveCommand(command, extraPatterns)) return false;
  const analysis = getCommandCategories(command);
  if (!analysis.fullyKnown) return false;
  return analysis.categories.every((c) => autoApproved.has(c));
}

// ---------------------------------------------------------------------------
// Shell-feature detection (sandbox wrapping)
// ---------------------------------------------------------------------------

/**
 * Does the command need a shell to interpret it (pipes, redirects, chaining,
 * expansion, subshells)? Used to decide whether Sandboxie needs `cmd /c`.
 */
export function needsShell(command: string): boolean {
  const segments = splitCommandSegments(command);
  if (segments.length > 1) return true;
  if (/\n/.test(command)) return true;
  // Redirections, expansion, subshells, globs, backgrounding
  return /[<>]|\$\(|\$\{|\$[A-Za-z0-9_@*?#-]|[*?{}\[\]]|\\|\(|\)/.test(command);
}
