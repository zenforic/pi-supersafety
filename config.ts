/**
 * Configuration types and loading for pi-supersafety
 *
 * Config files (project overrides global):
 * - ~/.pi/agent/extensions/supersafety.json  (global)
 * - <cwd>/.pi/supersafety.json               (project-local)
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SandboxieConfig {
  /** Whether to offer "Run Sandboxed" as an option in the approval flow */
  enabled: boolean;
  /** Name of the Sandboxie box to use (default: "DefaultBox") */
  boxName: string;
  /** Path to Sandboxie Start.exe — auto-detected if omitted */
  startPath?: string;
}

export interface BashSafetyConfig {
  /** Enable shell command approval gating */
  enabled: boolean;
  /**
   * When true, ALL shell commands require approval (Claude Code style).
   * When false, only destructive commands (rm -rf, sudo, format, …) require approval.
   */
  checkProjectFolder: boolean;
  /**
   * Tool names treated as shell commands (approval + sandbox wrapping).
   * Pi's built-ins are "bash" and "powershell"; add custom shell-like tools here.
   */
  tools: string[];
  /** Extra regex sources (case-insensitive) that mark a command as destructive */
  extraDestructivePatterns: string[];
  /** Sandboxie integration settings */
  sandbox: SandboxieConfig;
}

export interface FileSafetyConfig {
  /** Require approval for file operations (optionally only outside the project) */
  enabled: boolean;
  /** If true, only check operations outside project; if false, ALL file ops need approval */
  outsideProjectOnly: boolean;
  /**
   * Which file tools to gate. Built-in names: "write", "edit", "read", "grep",
   * "find", "ls" — plus any custom tool that takes a `path` argument.
   * "bash" is kept for backwards compatibility (bash is gated by `bash` instead).
   */
  tools: string[];
  /** Paths (relative or absolute) that are always allowed even if they'd be blocked */
  allowedPaths: string[];
}

/**
 * Approval gate for every tool supersafety has no dedicated rule for:
 * codemode, web_search, web_fetch, ask_user_question, MCP tools
 * (`mcp__server__tool`), and any tool registered by another extension.
 */
export interface OtherToolSafetyConfig {
  /** Ask for approval before running tools outside the built-in shell/file rules */
  enabled: boolean;
  /**
   * Tool-name patterns to gate. Empty = every tool not handled elsewhere.
   * Supports `*` wildcards, e.g. ["mcp__*", "web_*"].
   */
  include: string[];
  /**
   * Tool-name patterns never gated (wins over `include`).
   * Defaults keep read-only built-ins and the interactive question tool out.
   */
  exclude: string[];
  /** Offer "Allow All \"<tool>\" Calls" (per-tool session approval) */
  sessionApprovals: boolean;
  /** Offer "Allow All Other Tools" (one approval unlocks every other tool this session) */
  allowAllToolsApproval: boolean;
  /** Max characters of tool arguments shown in the dialog (0 hides arguments) */
  maxArgPreview: number;
}

export interface SupersafetyConfig {
  /** Master switch — disable everything */
  enabled: boolean;
  /** Shell (bash/powershell) safety */
  bash: BashSafetyConfig;
  /** File operation safety */
  fileOperations: FileSafetyConfig;
  /** Approval for all other tools (codemode, web_fetch, MCP, extension tools, …) */
  otherTools: OtherToolSafetyConfig;
  /** Approval dialog timeout in seconds (0 disables the timeout) */
  approvalTimeoutSeconds: number;
  /**
   * Behaviour when no dialog-capable UI exists (`pi -p`, JSON mode, SDK):
   * - "deny" (default, fail-safe): anything that would prompt is denied
   * - "allow": skip prompts and let tools run
   */
  nonInteractive: "deny" | "allow";
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG: SupersafetyConfig = {
  enabled: true,
  bash: {
    enabled: true,
    // When true, ALL shell commands require approval (Claude Code style).
    // When false, only destructive commands (rm -rf, sudo, etc.) require approval.
    checkProjectFolder: true,
    tools: ["bash", "powershell"],
    extraDestructivePatterns: [],
    sandbox: {
      enabled: true,
      boxName: "DefaultBox",
      startPath: undefined,
    },
  },
  fileOperations: {
    enabled: true,
    // When true, only file operations OUTSIDE the project directory require approval.
    // When false, ALL file operations require approval.
    outsideProjectOnly: true,
    tools: ["write", "edit", "bash"],
    allowedPaths: [],
  },
  otherTools: {
    enabled: true,
    include: [],
    exclude: ["read", "grep", "find", "ls", "ask_user_question"],
    sessionApprovals: true,
    allowAllToolsApproval: true,
    maxArgPreview: 400,
  },
  // 2 minutes, matching the historical behaviour of the dialogs.
  approvalTimeoutSeconds: 120,
  nonInteractive: "deny",
};

// ---------------------------------------------------------------------------
// Auto-detect Sandboxie Start.exe
// ---------------------------------------------------------------------------

function detectSandboxieStartPath(): string | undefined {
  const candidates = [
    "C:\\Program Files\\Sandboxie\\Start.exe",
    "C:\\Program Files\\Sandboxie-Plus\\Start.exe",
    "C:\\Program Files (x86)\\Sandboxie\\Start.exe",
    "C:\\Program Files (x86)\\Sandboxie-Plus\\Start.exe",
  ];

  for (const path of candidates) {
    if (existsSync(path)) {
      return path;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Config loading
// ---------------------------------------------------------------------------

function loadJsonFile(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function deepMerge<T extends Record<string, unknown>>(base: T, override: Record<string, unknown> | undefined): T {
  if (!override) return base;
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof result[key] === "object" &&
      result[key] !== null &&
      !Array.isArray(result[key])
    ) {
      (result as Record<string, unknown>)[key] = deepMerge(
        result[key] as Record<string, unknown>,
        value as Record<string, unknown>,
      );
    } else {
      (result as Record<string, unknown>)[key] = value;
    }
  }
  return result;
}

/**
 * Load configuration from global + project config files.
 * Project config overrides global config.
 */
export function loadConfig(cwd: string): SupersafetyConfig {
  // Try to find global config in common locations
  const home = process.env.HOME || process.env.USERPROFILE || homedir() || "";
  const globalPaths = [
    join(home, ".pi", "agent", "extensions", "supersafety.json"),
    join(home, ".pi", "supersafety.json"),
  ];

  let globalConfig: Record<string, unknown> | undefined;
  for (const path of globalPaths) {
    const data = loadJsonFile(path);
    if (data) {
      globalConfig = data;
      break;
    }
  }

  // Project config
  const projectConfig = loadJsonFile(join(cwd, ".pi", "supersafety.json"));

  // Merge: defaults < global < project
  const withGlobal = deepMerge(DEFAULT_CONFIG as unknown as Record<string, unknown>, globalConfig ?? {});
  const merged = deepMerge(withGlobal, projectConfig ?? {});
  const final = merged as unknown as SupersafetyConfig;

  // Tolerate hand-written configs with missing/odd values
  final.bash.tools = Array.isArray(final.bash.tools) && final.bash.tools.length > 0
    ? final.bash.tools
    : DEFAULT_CONFIG.bash.tools;
  final.bash.extraDestructivePatterns = Array.isArray(final.bash.extraDestructivePatterns)
    ? final.bash.extraDestructivePatterns.filter((p): p is string => typeof p === "string")
    : [];
  final.fileOperations.tools = Array.isArray(final.fileOperations.tools)
    ? final.fileOperations.tools
    : DEFAULT_CONFIG.fileOperations.tools;
  final.fileOperations.allowedPaths = Array.isArray(final.fileOperations.allowedPaths)
    ? final.fileOperations.allowedPaths
    : [];
  final.otherTools.include = Array.isArray(final.otherTools.include) ? final.otherTools.include : [];
  final.otherTools.exclude = Array.isArray(final.otherTools.exclude)
    ? final.otherTools.exclude
    : DEFAULT_CONFIG.otherTools.exclude;
  if (typeof final.approvalTimeoutSeconds !== "number") {
    final.approvalTimeoutSeconds = DEFAULT_CONFIG.approvalTimeoutSeconds;
  }
  if (final.nonInteractive !== "allow") {
    final.nonInteractive = "deny";
  }
  if (typeof final.otherTools.maxArgPreview !== "number") {
    final.otherTools.maxArgPreview = DEFAULT_CONFIG.otherTools.maxArgPreview;
  }

  // Auto-detect Sandboxie path if not configured
  if (final.bash.sandbox.enabled && !final.bash.sandbox.startPath) {
    final.bash.sandbox.startPath = detectSandboxieStartPath();
  }

  return final;
}

/** Convert the configured timeout (seconds) into the ms the dialogs expect. */
export function approvalTimeoutMs(config: SupersafetyConfig): number {
  return config.approvalTimeoutSeconds > 0 ? config.approvalTimeoutSeconds * 1000 : 0;
}

/**
 * Match a tool name against a list of `*` wildcard patterns
 * (also matches plain names). Case-insensitive.
 */
export function matchesToolPattern(toolName: string, patterns: string[]): boolean {
  const name = toolName.toLowerCase();
  for (const pattern of patterns) {
    const p = pattern.toLowerCase().trim();
    if (!p) continue;
    if (p === "*") return true;
    if (!p.includes("*")) {
      if (name === p) return true;
      continue;
    }
    const source = "^" + p.split("*").map(escapeRegExp).join(".*") + "$";
    try {
      if (new RegExp(source).test(name)) return true;
    } catch {
      /* ignore malformed pattern */
    }
  }
  return false;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
