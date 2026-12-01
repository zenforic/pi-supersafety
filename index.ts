/**
 * pi-supersafety — Comprehensive safety extension
 *
 * Requires approval for:
 * - Shell commands (bash / powershell, `!` and `!!` user commands)
 * - File operations (project-scoped, configurable tools)
 * - Any other tool pi can run: codemode, web_search, web_fetch,
 *   ask_user_question, MCP tools and tools registered by other extensions
 *
 * Features:
 * - Chain-aware parsing: `cd out && rm -rf build` is checked segment by segment
 * - Sandboxie integration: "Run Sandboxed" option for shell commands
 * - Global + project-level configuration
 * - Master on/off switch, session auto-approvals (per category / per tool)
 * - /supersafety, /supersafety-enable, /supersafety-disable, /supersafety-reset
 *
 * Config (.pi/supersafety.json or ~/.pi/agent/extensions/supersafety.json):
 * ```json
 * {
 *   "enabled": true,
 *   "approvalTimeoutSeconds": 120,
 *   "nonInteractive": "deny",
 *   "bash": {
 *     "enabled": true,
 *     "checkProjectFolder": true,
 *     "tools": ["bash", "powershell"],
 *     "extraDestructivePatterns": ["ansible-playbook"],
 *     "sandbox": {
 *       "enabled": true,
 *       "boxName": "DefaultBox",
 *       "startPath": "C:\\Program Files\\Sandboxie-Plus\\Start.exe"
 *     }
 *   },
 *   "fileOperations": {
 *     "enabled": true,
 *     "outsideProjectOnly": true,
 *     "tools": ["write", "edit", "bash"],
 *     "allowedPaths": []
 *   },
 *   "otherTools": {
 *     "enabled": true,
 *     "include": [],
 *     "exclude": ["read", "grep", "find", "ls", "ask_user_question"],
 *     "sessionApprovals": true,
 *     "allowAllToolsApproval": true,
 *     "maxArgPreview": 400
 *   }
 * }
 * ```
 */

import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { matchesKey, Key } from "@earendil-works/pi-tui";
import {
  approveBashCommand,
  approveFileOperation,
  approveToolCall,
  formatCommandPreview,
} from "./approval";
import {
  describeDestructive,
  getCommandCategories,
  isAutoApproved,
  isDestructiveCommand,
  needsShell,
  splitCommandSegments,
} from "./command";
import type { SandboxieConfig, SupersafetyConfig } from "./config";
import { approvalTimeoutMs, loadConfig, matchesToolPattern } from "./config";
import { describeToolSource, extractPaths, summarizeToolInput } from "./preview";

// ---------------------------------------------------------------------------
// Path resolution helpers
// ---------------------------------------------------------------------------

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Resolve a path argument to an absolute path, normalizing it.
 * Handles leading @ (some models prepend @ to paths).
 */
function resolvePathArg(argPath: string, cwd: string): string {
  // Strip leading @ that some models add
  let cleaned = argPath.startsWith("@") ? argPath.slice(1) : argPath;
  if (isAbsolute(cleaned)) {
    return normalize(cleaned);
  }
  return normalize(resolve(cwd, cleaned));
}

/**
 * Check if an absolute path is inside the project directory.
 * Ensures we match directory boundaries (C:\foo is not inside C:\f).
 */
function isInsideProject(absolutePath: string, projectDir: string): boolean {
  let normalizedProject = normalize(projectDir).toLowerCase();
  // Ensure project dir ends with path separator for proper prefix matching
  if (!normalizedProject.endsWith("\\") && !normalizedProject.endsWith("/")) {
    normalizedProject += "\\";
  }
  const normalizedPath = normalize(absolutePath).toLowerCase();
  // Exact match (the path IS the project dir) or starts with project dir + separator
  return normalizedPath === normalizedProject.slice(0, -1) || normalizedPath.startsWith(normalizedProject);
}

/**
 * Check if a path matches any of the allowed paths in config.
 */
function isAllowedPath(absolutePath: string, allowedPaths: string[]): boolean {
  for (const allowed of allowedPaths) {
    const resolved = isAbsolute(allowed) ? normalize(allowed) : normalize(resolve(process.cwd(), allowed));
    if (absolutePath.toLowerCase().startsWith(resolved.toLowerCase())) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  // CLI flag to disable entirely
  pi.registerFlag("no-supersafety", {
    description: "Disable pi-supersafety extension",
    type: "boolean",
    default: false,
  });

  let config: SupersafetyConfig = loadConfig(process.cwd());
  let sandboxAvailable = !!(config.bash.sandbox.enabled && config.bash.sandbox.startPath);

  // Session-scoped auto-approvals
  const autoApprovedCategories = new Set<string>();
  const autoApprovedTools = new Set<string>();
  let allOtherToolsApproved = false;

  function resetSessionApprovals() {
    autoApprovedCategories.clear();
    autoApprovedTools.clear();
    allOtherToolsApproved = false;
  }

  function reloadConfig(cwd: string) {
    config = loadConfig(cwd);
    sandboxAvailable = !!(config.bash.sandbox.enabled && config.bash.sandbox.startPath);
  }

  function timeoutMs(): number {
    return approvalTimeoutMs(config);
  }

  /**
   * No dialog-capable UI (`pi -p`, JSON mode, SDK).
   * Returns true when the call must be denied, false when it may proceed.
   */
  function nonInteractiveDenies(ctx: ExtensionContext): boolean {
    if (ctx.hasUI) return false;
    return config.nonInteractive !== "allow";
  }

  /** True when there is no UI and the config says to let things through. */
  function nonInteractiveAllows(ctx: ExtensionContext): boolean {
    return !ctx.hasUI && config.nonInteractive === "allow";
  }

  // -----------------------------------------------------------------------
  // Status line
  // -----------------------------------------------------------------------

  function updateStatus(ctx: ExtensionContext) {
    if (!config.enabled) {
      ctx.ui.setStatus("supersafety", ctx.ui.theme.fg("warning", "🛡️ Supersafety: disabled"));
      return;
    }

    const parts: string[] = [];
    if (config.bash.enabled) {
      parts.push("bash");
    }
    if (config.fileOperations.enabled) {
      parts.push("files");
    }
    if (config.otherTools.enabled) {
      parts.push("tools");
    }
    if (sandboxAvailable) {
      parts.push(`sandbox(${config.bash.sandbox.boxName})`);
    }

    const session: string[] = [];
    if (allOtherToolsApproved) session.push("all-tools");
    if (autoApprovedTools.size > 0) session.push(...[...autoApprovedTools].map((t) => `✓${t}`));
    if (autoApprovedCategories.size > 0) {
      session.push(...[...autoApprovedCategories].map((c) => `✓${c}`));
    }
    const suffix = session.length > 0 ? ` · ${session.slice(0, 4).join(" ")}${session.length > 4 ? " …" : ""}` : "";

    ctx.ui.setStatus(
      "supersafety",
      ctx.ui.theme.fg("success", `🛡️ Supersafety: ${parts.join(", ")}${suffix}`),
    );
  }

  // -----------------------------------------------------------------------
  // Session start — load config, set status, register skill path
  // -----------------------------------------------------------------------

  pi.on("session_start", async (_event, ctx) => {
    const disabled = pi.getFlag("no-supersafety") as boolean;
    if (disabled) {
      config = { ...config, enabled: false };
      ctx.ui.notify("Supersafety disabled via --no-supersafety", "warning");
      ctx.ui.setStatus("supersafety", ctx.ui.theme.fg("warning", "🛡️ Supersafety: disabled (flag)"));
      return;
    }

    reloadConfig(ctx.cwd);
    resetSessionApprovals();

    if (!config.enabled) {
      ctx.ui.notify("Supersafety disabled via config", "info");
      ctx.ui.setStatus("supersafety", ctx.ui.theme.fg("warning", "🛡️ Supersafety: disabled (config)"));
      return;
    }

    updateStatus(ctx);

    if (config.bash.sandbox.enabled && !config.bash.sandbox.startPath) {
      ctx.ui.notify("Supersafety: Sandboxie Start.exe not found — sandbox option unavailable", "warning");
    }
  });

  // -----------------------------------------------------------------------
  // Resources — register bundled skill
  // -----------------------------------------------------------------------

  pi.on("resources_discover", () => {
    const skillPath = join(__dirname, "skills", "sandboxie-boxing", "SKILL.md");
    return {
      skillPaths: [skillPath],
    };
  });

  // -----------------------------------------------------------------------
  // Shell approval (shared by tool_call and user_bash)
  // -----------------------------------------------------------------------

  interface ShellDecision {
    approved: boolean;
    sandboxed: boolean;
    message?: string;
    deniedLabel: string;
  }

  async function requestShellApproval(
    command: string,
    ctx: ExtensionContext,
    label: string,
  ): Promise<ShellDecision> {
    const extra = config.bash.extraDestructivePatterns;
    const checkAll = config.bash.checkProjectFolder;
    const destructive = isDestructiveCommand(command, extra);

    if (!checkAll && !destructive) {
      return { approved: true, sandboxed: false, deniedLabel: "" };
    }

    // Whole line must be covered by previously approved categories. A chained
    // one-liner like `git add . && rm -rf dist` still prompts even when "git"
    // was auto-approved earlier in the session.
    if (isAutoApproved(command, autoApprovedCategories, extra)) {
      return { approved: true, sandboxed: false, deniedLabel: "" };
    }

    if (nonInteractiveAllows(ctx)) {
      return { approved: true, sandboxed: false, deniedLabel: "" };
    }
    if (nonInteractiveDenies(ctx)) {
      return {
        approved: false,
        sandboxed: false,
        deniedLabel: "Bash command denied (no UI to ask, nonInteractive: \"deny\")",
      };
    }

    const categories = getCommandCategories(command);
    const note = destructive
      ? describeDestructive(command, extra) ?? "destructive command"
      : categories.unknown.length > 0
        ? `unrecognised command: ${categories.unknown.join(", ")}`
        : undefined;

    const result = await approveBashCommand(ctx, command, config.bash.sandbox, ctx.cwd, {
      // Only offer the holdouts: categories already session-approved are
      // filtered out so the dialog shrinks as the user ticks boxes.
      categories: categories.fullyKnown
        ? categories.categories.filter((c) => !autoApprovedCategories.has(c))
        : [],
      note,
      timeoutMs: timeoutMs(),
      toolLabel: label,
    });

    if (result.allowAllCategories && result.allowAllCategories.length > 0) {
      for (const category of result.allowAllCategories) autoApprovedCategories.add(category);
      ctx.ui.notify(
        `All ${result.allowAllCategories.join("/")} commands auto-approved for this session`,
        "info",
      );
      updateStatus(ctx);
    }

    if (!result.approved) {
      return {
        approved: false,
        sandboxed: false,
        message: result.timedOut
          ? "Command denied: approval dialog timed out"
          : result.message,
        deniedLabel: result.timedOut ? "Bash command timed out waiting for approval" : "Bash command denied by user",
      };
    }

    return { approved: true, sandboxed: result.sandboxed, deniedLabel: "Bash command denied by user" };
  }

  // -----------------------------------------------------------------------
  // tool_call — intercept shell tools, file tools and everything else
  // -----------------------------------------------------------------------

  pi.on("tool_call", async (event, ctx) => {
    if (!config.enabled) return undefined;

    const toolName = event.toolName;
    const input = event.input as Record<string, unknown> | undefined;

    // ---------------------------------------------------------------------
    // Shell command approval (bash, powershell, custom shell tools)
    // ---------------------------------------------------------------------
    if (isShellTool(toolName)) {
      if (!config.bash.enabled) return undefined;
      const command = typeof input?.command === "string" ? input.command : undefined;
      if (!command) return undefined;

      const result = await requestShellApproval(command, ctx, toolName === "powershell" ? "PowerShell" : "Bash");
      if (!result.approved) {
        if (result.message) pi.sendUserMessage(result.message, { deliverAs: "steer" });
        ctx.ui.notify(result.deniedLabel, "warning");
        return { block: true, reason: "Command denied by user" };
      }

      if (result.sandboxed) {
        const wrapped = wrapForSandbox(command, toolName, config.bash.sandbox);
        if (wrapped && input) {
          input.command = wrapped;
          ctx.ui.notify(`Running sandboxed in ${config.bash.sandbox.boxName}`, "info");
        }
      }

      return undefined;
    }

    // ---------------------------------------------------------------------
    // File operation approval (write, edit, read, grep, find, ls, …)
    // ---------------------------------------------------------------------
    if (config.fileOperations.enabled && config.fileOperations.tools.includes(toolName) && input) {
      const paths = extractPaths(input);
      const pathArg = paths[0];
      if (pathArg) {
        const absolutePath = resolvePathArg(pathArg, ctx.cwd);
        const insideProject = isInsideProject(absolutePath, ctx.cwd);

        const skipInside = config.fileOperations.outsideProjectOnly && insideProject;
        const allowed = isAllowedPath(absolutePath, config.fileOperations.allowedPaths);

        if (!skipInside && !allowed) {
          if (nonInteractiveAllows(ctx)) return undefined;
          if (nonInteractiveDenies(ctx)) {
            ctx.ui.notify(`File operation denied (no UI): ${absolutePath}`, "warning");
            return { block: true, reason: "File operation denied by user" };
          }
          const note = insideProject ? "in project" : "outside project";
          const extra = paths.length > 1 ? ` (+${paths.length - 1} more paths)` : "";
          const result = await approveFileOperation(
            ctx,
            toolName,
            absolutePath + extra,
            ctx.cwd,
            { note, timeoutMs: timeoutMs() },
          );
          if (!result.approved) {
            if (result.message) pi.sendUserMessage(result.message, { deliverAs: "steer" });
            ctx.ui.notify(`File operation denied: ${absolutePath}`, "warning");
            return { block: true, reason: "File operation denied by user" };
          }
        }
        return undefined;
      }
      // No recognisable path argument — fall through to the generic gate
    }

    // ---------------------------------------------------------------------
    // Everything else: codemode, web_search, web_fetch, MCP tools,
    // extension tools and any tool pi grows later.
    // ---------------------------------------------------------------------
    if (shouldGateOtherTool(toolName)) {
      if (allOtherToolsApproved || autoApprovedTools.has(toolName)) return undefined;

      if (nonInteractiveAllows(ctx)) return undefined;
      if (nonInteractiveDenies(ctx)) {
        ctx.ui.notify(`${toolName} denied (no UI): ${describeToolSource(toolName)}`, "warning");
        return { block: true, reason: `${toolName} denied by user` };
      }

      const preview = summarizeToolInput(toolName, input, config.otherTools.maxArgPreview);
      const result = await approveToolCall(ctx, toolName, preview, {
        allowSessionApproval: config.otherTools.sessionApprovals,
        allowAllToolsApproval: config.otherTools.allowAllToolsApproval,
        note: describeToolSource(toolName),
        timeoutMs: timeoutMs(),
      });

      if (result.allowTool) {
        autoApprovedTools.add(toolName);
        ctx.ui.notify(`All "${toolName}" calls auto-approved for this session`, "info");
        updateStatus(ctx);
      }
      if (result.allowAllTools) {
        allOtherToolsApproved = true;
        ctx.ui.notify("All other tools auto-approved for this session", "info");
        updateStatus(ctx);
      }

      if (!result.approved) {
        if (result.message) pi.sendUserMessage(result.message, { deliverAs: "steer" });
        ctx.ui.notify(`${toolName} denied by user`, "warning");
        return { block: true, reason: `${toolName} denied by user` };
      }
    }

    return undefined;
  });

  // -----------------------------------------------------------------------
  // user_bash — intercept ! and !! user commands
  // -----------------------------------------------------------------------

  pi.on("user_bash", async (event, ctx) => {
    if (!config.enabled || !config.bash.enabled) return undefined;

    const command = event.command;
    const result = await requestShellApproval(command, ctx, "Bash (!)");

    if (!result.approved) {
      if (result.message) pi.sendUserMessage(result.message, { deliverAs: "steer" });
      ctx.ui.notify(result.deniedLabel || "User bash command denied", "warning");
      // Block by returning a result directly
      return {
        result: {
          output: result.message ?? "Command denied by user",
          exitCode: 1,
          cancelled: false,
          truncated: false,
        },
      };
    }

    // If sandboxed, wrap via custom operations
    if (result.sandboxed) {
      const localOps = createLocalBashOperations();
      ctx.ui.notify(`Running sandboxed in ${config.bash.sandbox.boxName}`, "info");
      return {
        operations: {
          exec(cmd, cwd, options) {
            const wrapped = wrapForSandbox(cmd, "bash", config.bash.sandbox);
            return localOps.exec(wrapped ?? cmd, cwd, options);
          },
        },
      };
    }

    return undefined; // Pass through to normal execution
  });

  // -----------------------------------------------------------------------
  // /supersafety command — show current config
  // -----------------------------------------------------------------------

  pi.registerCommand("supersafety", {
    description: "Show supersafety configuration and status",
    handler: async (_args, ctx) => {
      reloadConfig(ctx.cwd);

      const sessionLines: string[] = [];
      if (allOtherToolsApproved) sessionLines.push("  all other tools");
      for (const tool of autoApprovedTools) sessionLines.push(`  ${tool}`);
      for (const category of autoApprovedCategories) sessionLines.push(`  ${category} commands`);

      await ctx.ui.custom((_tui, theme, _kb, done) => {
        const makeSep = (width: number): string =>
          theme.fg("border", "─").repeat(Math.max(0, width - 2));

        const contentLines: string[] = [
          theme.fg("accent", theme.bold(" 🛡️ Supersafety Configuration ")),
          `Enabled: ${config.enabled ? theme.fg("success", "Yes") : theme.fg("error", "No")}`,
          `Approval timeout: ${config.approvalTimeoutSeconds > 0 ? `${config.approvalTimeoutSeconds}s` : "none"}`,
          `Without UI (pi -p): ${config.nonInteractive}`,
          "",
          theme.fg("accent", "Shell Commands:"),
          `  Enabled: ${config.bash.enabled ? "Yes" : "No"}`,
          `  Check project folder: ${config.bash.checkProjectFolder ? "Yes" : "No"}`,
          `  Tools: ${config.bash.tools.join(", ")}`,
          `  Extra patterns: ${config.bash.extraDestructivePatterns.length > 0 ? config.bash.extraDestructivePatterns.join(", ") : "(none)"}`,
          "",
          theme.fg("accent", "Sandboxie:"),
          `  Enabled: ${config.bash.sandbox.enabled ? "Yes" : "No"}`,
          `  Box: ${config.bash.sandbox.boxName}`,
          `  Start.exe: ${config.bash.sandbox.startPath || theme.fg("warning", "Not found")}`,
          "",
          theme.fg("accent", "File Operations:"),
          `  Enabled: ${config.fileOperations.enabled ? "Yes" : "No"}`,
          `  Outside project only: ${config.fileOperations.outsideProjectOnly ? "Yes" : "No"}`,
          `  Tools: ${config.fileOperations.tools.join(", ")}`,
          `  Allowed paths: ${config.fileOperations.allowedPaths.length > 0 ? config.fileOperations.allowedPaths.join(", ") : "(none)"}`,
          "",
          theme.fg("accent", "Other Tools (codemode, web_fetch, MCP, …):"),
          `  Enabled: ${config.otherTools.enabled ? "Yes" : "No"}`,
          `  Include: ${config.otherTools.include.length > 0 ? config.otherTools.include.join(", ") : "(everything)"}`,
          `  Exclude: ${config.otherTools.exclude.length > 0 ? config.otherTools.exclude.join(", ") : "(none)"}`,
          `  Session approvals: ${config.otherTools.sessionApprovals ? "per tool" : "no"}${config.otherTools.allowAllToolsApproval ? " + all tools" : ""}`,
          `  Argument preview: ${config.otherTools.maxArgPreview > 0 ? `${config.otherTools.maxArgPreview} chars` : "hidden"}`,
          "",
          theme.fg("accent", "Auto-approved this session:"),
          ...(sessionLines.length > 0 ? sessionLines : [theme.fg("muted", "  (nothing yet)")]),
          theme.fg("muted", "Press Esc or Enter to close"),
        ];

        return {
          render: (width: number): string[] => {
            const sep = makeSep(width);
            return [sep, ...contentLines, sep];
          },
          handleInput: (data: string) => {
            if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) {
              done(undefined);
            }
          },
          invalidate: () => {},
        };
      }, { overlay: true });
    },
  });

  // -----------------------------------------------------------------------
  // /supersafety-enable / -disable / -reset commands
  // -----------------------------------------------------------------------

  pi.registerCommand("supersafety-enable", {
    description: "Enable supersafety for this session",
    handler: async (_args, ctx) => {
      config = { ...config, enabled: true };
      sandboxAvailable = !!(config.bash.sandbox.enabled && config.bash.sandbox.startPath);
      updateStatus(ctx);
      ctx.ui.notify("Supersafety enabled", "info");
    },
  });

  pi.registerCommand("supersafety-disable", {
    description: "Disable supersafety for this session",
    handler: async (_args, ctx) => {
      config = { ...config, enabled: false };
      ctx.ui.setStatus("supersafety", ctx.ui.theme.fg("warning", "🛡️ Supersafety: disabled"));
      ctx.ui.notify("Supersafety disabled", "warning");
    },
  });

  pi.registerCommand("supersafety-reset", {
    description: "Clear session auto-approvals (categories and tools)",
    handler: async (_args, ctx) => {
      resetSessionApprovals();
      updateStatus(ctx);
      ctx.ui.notify("Session auto-approvals cleared", "info");
    },
  });

  // -----------------------------------------------------------------------
  // Helpers bound to the current config
  // -----------------------------------------------------------------------

  function isShellTool(toolName: string): boolean {
    return config.bash.tools.includes(toolName);
  }

  /** Tools handled by the shell/file rules, or deliberately excluded. */
  function handledByDedicatedRules(toolName: string): boolean {
    return (
      isShellTool(toolName) ||
      toolName === "write" ||
      toolName === "edit" ||
      config.fileOperations.tools.includes(toolName)
    );
  }

  function shouldGateOtherTool(toolName: string): boolean {
    if (!config.otherTools.enabled) return false;
    if (matchesToolPattern(toolName, config.otherTools.exclude)) return false;
    if (handledByDedicatedRules(toolName)) return false;
    if (config.otherTools.include.length === 0) return true;
    return matchesToolPattern(toolName, config.otherTools.include);
  }
}

// ---------------------------------------------------------------------------
// Sandbox wrapping
// ---------------------------------------------------------------------------

/**
 * Wrap a command for sandboxed execution via Sandboxie Start.exe.
 *
 * Shell features (pipes, `&&`, `;`, redirects) need an interpreter, so they go
 * through `cmd.exe /c` (bash) or `powershell.exe -Command` (powershell).
 */
function wrapForSandbox(
  command: string,
  toolName: string,
  sandboxConfig: SandboxieConfig,
): string | undefined {
  if (!sandboxConfig.enabled || !sandboxConfig.startPath) {
    return undefined;
  }

  const boxFlag = `/box:${sandboxConfig.boxName}`;
  // Convert to Git Bash native path (/c/Program Files/...) so bash resolves it.
  const startPath = sandboxConfig.startPath
    .replace(/^([A-Za-z])\\/, (_, drive: string) => `/${drive.toLowerCase()}/`)
    .replace(/\\/g, "/");
  // MSYS_NO_PATHCONV=1 prevents Git Bash from converting flags like /wait into
  // paths (e.g. /wait → C:/Program Files/Git/wait) which Start.exe can't resolve.
  const prefix = `MSYS_NO_PATHCONV=1 "${startPath}" ${boxFlag} /wait /silent`;

  if (!needsShell(command)) {
    // Simple command — run directly, no cmd window flash
    return `${prefix} ${command}`;
  }

  const escaped = command.replace(/"/g, '""');
  if (toolName === "powershell") {
    return `${prefix} powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "${escaped}"`;
  }
  // Shell features need cmd.exe /c to interpret pipes, redirects, &&, ; …
  return `${prefix} cmd.exe /c "${escaped}"`;
}

// Re-export for tests and consumers
export { formatCommandPreview, splitCommandSegments };
