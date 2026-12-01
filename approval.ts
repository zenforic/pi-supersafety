/**
 * Approval dialogs for shell commands, file operations and any other tool.
 *
 * Provides a unified approval flow with:
 * - Shell commands: Allow / Deny / [ ] Allow all <category> (tickable) /
 *   Run Sandboxed / reason. Ticked boxes are applied when Allow (or Run
 *   Sandboxed) confirms, so multiple categories can be mixed at once.
 * - File operations: Allow / Deny / reason
 * - Any other tool (codemode, web_fetch, MCP, custom): Allow / Deny /
 *   [ ] Allow all <tool> / [ ] Allow all other tools / reason (tickable)
 * - "Type reason…" lets the user send a message to the agent before blocking
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Editor, type EditorTheme, Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { SandboxieConfig } from "./config";
import { formatCategory, splitCommandSegments } from "./command";

/** Default time after which a pending approval dialog auto-denies. */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// Shell command approval
// ---------------------------------------------------------------------------

export interface BashApprovalOptions {
  /** Categories offered as tickable "Allow all <X> commands" boxes (only when
   *  the whole line is covered). Checked boxes apply on Allow/Run Sandboxed. */
  categories?: string[];
  /** Why this command was flagged, e.g. "rm (rm)" — shown under the command */
  note?: string;
  /** Timeout in ms (0 disables). Defaults to DEFAULT_APPROVAL_TIMEOUT_MS */
  timeoutMs?: number;
  /** Human label for the tool, e.g. "Bash" or "PowerShell" */
  toolLabel?: string;
}

export interface BashApprovalResult {
  /** Whether the command was approved */
  approved: boolean;
  /** Whether the user chose to run sandboxed */
  sandboxed: boolean;
  /** Categories the user chose to auto-approve for the rest of the session */
  allowAllCategories?: string[];
  /** Optional reason message when user denied with a note */
  message?: string;
  /** True when the dialog expired without an answer */
  timedOut?: boolean;
}

/**
 * Show the approval dialog for a shell command (bash/powershell/`!` commands).
 */
export async function approveBashCommand(
  ctx: ExtensionContext,
  command: string,
  sandboxConfig: SandboxieConfig,
  cwd: string,
  options: BashApprovalOptions = {},
): Promise<BashApprovalResult> {
  if (!ctx.hasUI) {
    return { approved: false, sandboxed: false };
  }

  const outside = isOutsideProjectCommand(command, cwd);
  const locationTag = outside ? " (outside project)" : "";
  const categories = (options.categories ?? []).map(formatCategory);

  const displayOptions: ApprovalOption[] = [
    { label: "Allow", action: "allow" },
    { label: "Deny", action: "deny" },
  ];
  for (const category of categories) {
    displayOptions.push({
      label: `Allow All ${category} Commands`,
      action: `allow-all:${category.toLowerCase()}`,
      toggle: true,
    });
  }
  if (sandboxConfig.enabled && sandboxConfig.startPath) {
    displayOptions.push({ label: `Run Sandboxed (${sandboxConfig.boxName})`, action: "sandbox" });
  }
  displayOptions.push({ label: "Type reason...", action: "reason" });

  const toolLabel = options.toolLabel ?? "Shell Command";
  const title = `${toolLabel}${locationTag}`;
  const lines = [`Allow execution?`, "", ...formatCommandPreview(command)];
  if (options.note) lines.push("", themeNote(options.note));
  const subtitle = lines.join("\n");

  const result = await showApprovalDialog(ctx, title, subtitle, displayOptions, {
    timeoutMs: options.timeoutMs,
  });
  return processApprovalResult(result);
}

function themeNote(note: string): string {
  return `\u26a0 ${note}`;
}

/**
 * Render a (possibly chained) command for the dialog: one segment per line so
 * `cd out && rm -rf build` never hides a dangerous tail behind an ellipsis.
 */
export function formatCommandPreview(command: string, maxSegments = 8): string[] {
  const trimmed = command.trim();
  const segments = splitCommandSegments(trimmed);

  if (segments.length <= 1) {
    const single = trimmed.length > 200 ? trimmed.slice(0, 200) + "..." : trimmed;
    return [`  ${single}`];
  }

  const shown = segments.slice(0, maxSegments);
  const out = shown.map((s, i) => `  ${i + 1}. ${s.length > 160 ? s.slice(0, 160) + "..." : s}`);
  if (segments.length > shown.length) out.push(`  … ${segments.length - shown.length} more`);
  return out;
}

// ---------------------------------------------------------------------------
// File operation approval
// ---------------------------------------------------------------------------

export interface FileApprovalResult {
  approved: boolean;
  /** Optional reason message when user denied with a note */
  message?: string;
  timedOut?: boolean;
}

export interface FileApprovalOptions {
  timeoutMs?: number;
  /** Extra line of context, e.g. "outside project directory" */
  note?: string;
}

/**
 * Show approval dialog for a file operation.
 */
export async function approveFileOperation(
  ctx: ExtensionContext,
  toolName: string,
  filePath: string,
  _cwd: string,
  options: FileApprovalOptions = {},
): Promise<FileApprovalResult> {
  if (!ctx.hasUI) {
    return { approved: false };
  }

  const verb = fileVerb(toolName);
  const title = options.note ? `File Operation (${options.note})` : "File Operation";
  const subtitle = `Allow ${verb.toLowerCase()}?\n\n  ${verb} ${filePath}`;

  const displayOptions: ApprovalOption[] = [
    { label: "Allow", action: "allow" },
    { label: "Deny", action: "deny" },
    { label: "Type reason...", action: "reason" },
  ];

  const result = await showApprovalDialog(ctx, title, subtitle, displayOptions, {
    timeoutMs: options.timeoutMs,
  });
  return processFileApprovalResult(result);
}

function fileVerb(toolName: string): string {
  switch (toolName) {
    case "write":
      return "Write to";
    case "edit":
      return "Edit";
    case "read":
      return "Read";
    case "grep":
      return "Grep in";
    case "find":
      return "Search in";
    case "ls":
      return "List";
    default:
      return "Modify";
  }
}

// ---------------------------------------------------------------------------
// Generic (any other tool) approval
// ---------------------------------------------------------------------------

export interface ToolApprovalOptions {
  /** Offer "Allow all <toolName> calls (session)" */
  allowSessionApproval?: boolean;
  /** Offer "Allow all other tools (session)" */
  allowAllToolsApproval?: boolean;
  /** Extra context line, e.g. "extension tool" */
  note?: string;
  timeoutMs?: number;
}

export interface ToolApprovalResult {
  approved: boolean;
  /** User chose "Allow all <toolName>" for the rest of the session */
  allowTool?: boolean;
  /** User chose "Allow all other tools" for the rest of the session */
  allowAllTools?: boolean;
  message?: string;
  timedOut?: boolean;
}

/**
 * Show approval dialog for an arbitrary tool call (codemode, web_fetch,
 * web_search, MCP tools, extension tools, …). Tool-name agnostic: the caller
 * supplies a preview string.
 */
export async function approveToolCall(
  ctx: ExtensionContext,
  toolName: string,
  previewLines: string[],
  options: ToolApprovalOptions = {},
): Promise<ToolApprovalResult> {
  if (!ctx.hasUI) {
    return { approved: false };
  }

  const displayOptions: ApprovalOption[] = [
    { label: "Allow", action: "allow" },
    { label: "Deny", action: "deny" },
  ];
  if (options.allowSessionApproval) {
    displayOptions.push({ label: `Allow All "${toolName}" Calls`, action: "allow-tool", toggle: true });
  }
  if (options.allowAllToolsApproval) {
    displayOptions.push({ label: "Allow All Other Tools", action: "allow-all-tools", toggle: true });
  }
  displayOptions.push({ label: "Type reason...", action: "reason" });

  const title = options.note ? `Tool: ${toolName} (${options.note})` : `Tool: ${toolName}`;
  const subtitle = [`Allow ${toolName} to run?`, "", ...previewLines].join("\n");

  const result = await showApprovalDialog(ctx, title, subtitle, displayOptions, {
    timeoutMs: options.timeoutMs,
  });

  if (!result) return { approved: false };
  if (result.timedOut) return { approved: false, timedOut: true };
  const approved = result.action === "allow" || result.action === "allow-tool" || result.action === "allow-all-tools";
  if (!approved) return { approved: false, message: result.message || undefined, timedOut: result.timedOut };
  const toggled = result.toggled ?? [];
  return {
    approved: true,
    allowTool: toggled.includes("allow-tool") || result.action === "allow-tool",
    allowAllTools: toggled.includes("allow-all-tools") || result.action === "allow-all-tools",
  };
}

// ---------------------------------------------------------------------------
// Shared approval dialog component
// ---------------------------------------------------------------------------

interface ApprovalOption {
  label: string;
  action: string;
  /** Rendered as a [ ]/[x] checkbox: Enter/Space/number toggles it instead of
   *  confirming. The checked set is applied when a terminal option (Allow,
   *  Run Sandboxed, …) is confirmed. */
  toggle?: boolean;
}

interface ApprovalDialogResult {
  action: string;
  message?: string;
  /** Actions of the checked toggle options when the dialog was confirmed */
  toggled?: string[];
  /** Set when the dialog auto-dismissed because it timed out */
  timedOut?: boolean;
}

interface ApprovalDialogUIOptions {
  timeoutMs?: number;
}

/**
 * Shared approval dialog with an inline "Type reason…" input mode.
 * Mirrors Claude Code's deny-with-reason UX.
 */
async function showApprovalDialog(
  ctx: ExtensionContext,
  title: string,
  subtitle: string,
  options: ApprovalOption[],
  uiOptions: ApprovalDialogUIOptions = {},
): Promise<ApprovalDialogResult | null> {
  const timeoutMs = uiOptions.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;

  return await ctx.ui.custom<ApprovalDialogResult | null>(
    (tui, theme, _kb, done) => {
      let optionIndex = 0;
      let editMode = false;
      let cachedLines: string[] | undefined;
      let finished = false;
      const checked = new Set<number>();
      const hasToggles = options.some((o) => o.toggle);

      const toggledActions = () =>
        options.filter((o, i) => o.toggle && checked.has(i)).map((o) => o.action);

      const finish = (result: ApprovalDialogResult | null) => {
        if (finished) return;
        finished = true;
        done(result);
      };

      const editorTheme: EditorTheme = {
        borderColor: (s) => theme.fg("accent", s),
        selectList: {
          selectedPrefix: (s) => theme.fg("accent", s),
          selectedText: (s) => theme.fg("accent", s),
          description: (s) => theme.fg("muted", s),
          scrollInfo: (s) => theme.fg("muted", s),
          noMatch: (s) => theme.fg("muted", s),
        },
      };
      const editor = new Editor(tui, editorTheme);

      editor.onSubmit = (value) => {
        const trimmed = value.trim();
        finish(trimmed ? { action: "deny", message: trimmed } : { action: "deny" });
      };

      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish({ action: "deny", timedOut: true }), timeoutMs);
        // Do not hold the event loop open for the timer alone
        (timer as unknown as { unref?: () => void }).unref?.();
      }

      function refresh() {
        cachedLines = undefined;
        tui.requestRender();
      }

      function toggleAt(index: number) {
        if (checked.has(index)) checked.delete(index);
        else checked.add(index);
        refresh();
      }

      function select(index: number) {
        const selected = options[index];
        if (!selected) return;
        if (selected.action === "reason") {
          editMode = true;
          refresh();
          return;
        }
        // Checkbox rows never confirm: they just toggle.
        if (selected.toggle) {
          toggleAt(index);
          return;
        }
        finish({ action: selected.action, toggled: toggledActions() });
      }

      function handleInput(data: string) {
        if (editMode) {
          if (matchesKey(data, Key.escape)) {
            editMode = false;
            editor.setText("");
            refresh();
            return;
          }
          editor.handleInput(data);
          refresh();
          return;
        }

        if (matchesKey(data, Key.up)) {
          optionIndex = Math.max(0, optionIndex - 1);
          refresh();
          return;
        }
        if (matchesKey(data, Key.down)) {
          optionIndex = Math.min(options.length - 1, optionIndex + 1);
          refresh();
          return;
        }
        if (matchesKey(data, Key.enter) || matchesKey(data, Key.space)) {
          select(optionIndex);
          return;
        }
        if (matchesKey(data, Key.escape)) {
          finish(null);
          return;
        }
        // Number keys jump straight to an option
        if (/^[1-9]$/.test(data)) {
          const index = Number(data) - 1;
          if (index < options.length) {
            optionIndex = index;
            select(index);
          }
        }
      }

      function render(width: number): string[] {
        if (cachedLines) return cachedLines;

        const lines: string[] = [];
        const add = (s: string) => lines.push(truncateToWidth(s, width));

        // Top border
        add(theme.fg("accent", "\u2500".repeat(width)));
        // Title with shield icon
        add(theme.fg("accent", theme.bold(` 🛡️ Supersafety: ${title}`)));
        // Subtitle (may be multi-line)
        for (const line of subtitle.split("\n")) {
          add(theme.fg("text", ` ${line}`));
        }
        lines.push("");

        // Options
        for (let i = 0; i < options.length; i++) {
          const opt = options[i];
          const selected = i === optionIndex;
          const isReason = opt.action === "reason";
          const prefix = selected ? theme.fg("accent", "> ") : "  ";

          const box = opt.toggle ? `[${checked.has(i) ? "x" : " "}] ` : "";
          if (isReason && editMode) {
            add(prefix + theme.fg("accent", `${i + 1}. ${box}${opt.label} \u270e`));
          } else if (selected) {
            add(prefix + theme.fg("accent", `${i + 1}. ${box}${opt.label}`));
          } else {
            add(`  ${theme.fg("text", `${i + 1}. ${box}${opt.label}`)}`);
          }
        }

        // Editor area
        if (editMode) {
          lines.push("");
          add(theme.fg("muted", " Reason (sent to agent):"));
          for (const line of editor.render(width - 2)) {
            add(` ${line}`);
          }
        }

        lines.push("");
        // Help text
        if (editMode) {
          add(theme.fg("dim", " Enter to submit \u2022 Esc to go back"));
        } else {
          const timeoutHint = timeoutMs > 0 ? ` \u2022 auto-denies in ${Math.round(timeoutMs / 1000)}s` : "";
          const toggleHint = hasToggles
            ? " \u2022 Space/Enter ticks boxes \u2022 Allow applies them"
            : " \u2022 Enter to select";
          add(theme.fg("dim", ` \u2191\u2193 navigate \u2022 1-9 select${toggleHint} \u2022 Esc to cancel${timeoutHint}`));
        }
        // Bottom border
        add(theme.fg("accent", "\u2500".repeat(width)));

        cachedLines = lines;
        return cachedLines;
      }

      return {
        render,
        invalidate: () => {
          cachedLines = undefined;
        },
        handleInput,
        dispose: () => {
          if (timer) clearTimeout(timer);
        },
      };
    },
    {
      // Keep the historical inline presentation; only report that pi is
      // blocked on the user (OSC 7501 program status) while the dialog is up.
      blocked: { kind: "permission", message: `Supersafety: ${title}` },
    },
  );
}

/**
 * Process raw dialog result into BashApprovalResult.
 */
function processApprovalResult(result: ApprovalDialogResult | null): BashApprovalResult {
  if (!result) {
    return { approved: false, sandboxed: false };
  }
  if (result.timedOut) {
    return { approved: false, sandboxed: false, timedOut: true };
  }
  const categories = (result.toggled ?? [])
    .filter((action) => action.startsWith("allow-all:"))
    .map((action) => action.slice("allow-all:".length));
  const allowAll = categories.length > 0 ? categories : undefined;
  if (result.action === "allow") {
    return { approved: true, sandboxed: false, allowAllCategories: allowAll };
  }
  if (result.action === "sandbox") {
    return { approved: true, sandboxed: true, allowAllCategories: allowAll };
  }
  if (result.action.startsWith("allow-all:")) {
    // Legacy path: an allow-all option that confirmed directly (not ticked).
    const category = result.action.slice("allow-all:".length);
    return { approved: true, sandboxed: false, allowAllCategories: [...new Set([category, ...(allowAll ?? [])])] };
  }
  return { approved: false, sandboxed: false, message: result.message || undefined };
}

/**
 * Process raw dialog result into FileApprovalResult.
 */
function processFileApprovalResult(result: ApprovalDialogResult | null): FileApprovalResult {
  if (!result) {
    return { approved: false };
  }
  if (result.timedOut) {
    return { approved: false, timedOut: true };
  }
  if (result.action === "allow") {
    return { approved: true };
  }
  return { approved: false, message: result.message || undefined, timedOut: result.timedOut };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Heuristic: does the command mention a path outside the project directory?
 * Absolute paths and `..` prefixes are treated as outside.
 */
export function isOutsideProjectCommand(command: string, cwd: string): boolean {
  const lowerCwd = cwd.toLowerCase().replace(/\\/g, "/");
  const tokens = command.split(/\s+/);
  for (const token of tokens) {
    const clean = token.replace(/^["']|["'],?$/g, "");
    if (!clean || clean.startsWith("-")) continue;
    if (/(^|[^A-Za-z0-9])\.\.[\\/]/.test(clean) || /^[A-Za-z]:[\\/]/.test(clean) || clean.startsWith("/")) {
      const normalized = clean.replace(/\\/g, "/").toLowerCase();
      if (!normalized.startsWith(lowerCwd)) return true;
    }
  }
  return false;
}
