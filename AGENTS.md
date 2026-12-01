# pi-supersafety

Comprehensive safety extension for [pi](https://github.com/earendil-works/pi) that requires user approval before executing commands and file operations, with Sandboxie integration for sandboxed execution.

Requires **pi 1.x**: the extension imports `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` (the pre-1.0 scope was `@mariozechner/*`).

## Architecture

```
pi-supersafety/
├── index.ts                          # Main extension entry point (events, commands, status, sandbox wrap)
├── command.ts                        # Chain-aware segmentation, destructive rules, command categories
├── approval.ts                       # Approval dialogs (shell, file, generic tool) + reason editor
├── config.ts                         # Config types, defaults, global + project merge, tool-pattern matching
├── preview.ts                        # Tool-agnostic argument previews and path extraction
├── sandbox.ts                        # Sandboxie Start.exe wrapper (standalone) + execCommand()
├── CHANGELOG.md                      # Shown by pi after a package update
├── README.md                         # User-facing documentation
├── tsconfig.json                     # Typecheck config (noEmit, bundler resolution)
├── test/
│   ├── command.test.ts               # Segmenting / destructive / category / needsShell tests
│   ├── tools.test.ts                 # Tool pattern matching, previews, path extraction tests
│   └── smoke.test.mjs                # Loads index.ts through jiti and drives the handlers
└── skills/
    └── sandboxie-boxing/
        └── SKILL.md                  # Bundled skill teaching the LLM about Sandboxie
```

## Module Responsibilities

- **`command.ts`** — `splitCommandSegments()` splits a command line on unquoted `;`, newline, `&&`, `||`, `|`, `|&` and background `&` while keeping quoted text, `$(…)`, `(…)` and redirections (`2>&1`, `&>log`) intact. `analyzeSegment()` resolves the real program of a segment (skipping `FOO=bar`, `sudo`, `env`, `nohup`, `time`, `xargs`, shell keywords). `isDestructiveCommand()` / `describeDestructive()` apply per-segment rules (`rm -rf`, `find -delete`, `git reset --hard`, `push --force`, `clean -fd`, `docker … prune`, `bash -c`, `taskkill /F`, `Remove-Item -Recurse`, …) plus user `extraDestructivePatterns`. `getCommandCategories()` / `isAutoApproved()` only report full coverage when every segment maps to a known category and nothing is destructive. `needsShell()` decides whether sandbox wrapping needs an interpreter.

- **`config.ts`** — Defines `SupersafetyConfig`, `BashSafetyConfig`, `FileSafetyConfig`, `OtherToolSafetyConfig`, `SandboxieConfig`. Loads `~/.pi/agent/extensions/supersafety.json` (global, also `~/.pi/supersafety.json`) and `<cwd>/.pi/supersafety.json` (project), auto-detects Sandboxie `Start.exe`, deep-merges (defaults < global < project) and normalises hand-written values. Helpers: `approvalTimeoutMs()`, `matchesToolPattern()` (`*` wildcards).

- **`approval.ts`** — One shared `ctx.ui.custom()` dialog (`showApprovalDialog`) with ↑/↓ navigation, `1`–`9` shortcuts, inline "Type reason…" `Editor`, an auto-deny timeout and `blocked: { kind: "permission" }` program status. Exposed as `approveBashCommand()` (Allow / Deny / Allow all `<category>` / Run Sandboxed / reason), `approveFileOperation()` and `approveToolCall()` (adds Allow all `<tool>` and Allow all other tools). `formatCommandPreview()` renders one chained segment per line. Non-interactive contexts return "not approved" unless the caller skipped the prompt.

- **`preview.ts`** — `summarizeToolInput()` renders the arguments of any tool for the dialog (whitelisted keys first, then remaining ones, records reduced to a `question`/`label`/`name`/`path`-style field, everything truncated). `describeToolSource()` labels built-in vs MCP (+ server name) vs extension tools. `extractPaths()` collects `path`/`paths`/`file`/`files`-style arguments for the file gate.

- **`sandbox.ts`** — `wrapWithSandbox()` wraps a command via `Start.exe /box:Name /wait /silent`, adding `cmd /c` only when `needsShell()` says an interpreter is required. `execCommand()` is a standalone executor (not used by the extension, available for future use) with `taskkill /T /F` process-tree killing on Windows.

- **`index.ts`** — Main extension. Registers:
  - `tool_call` handler: shell tools (`config.bash.tools`) → file tools (`config.fileOperations.tools`) → generic `otherTools` gate
  - `user_bash` handler: intercepts `!` and `!!` user commands
  - `session_start` handler: reloads config, clears session approvals, sets status bar
  - `resources_discover` handler: registers the bundled skill
  - Commands: `/supersafety`, `/supersafety-enable`, `/supersafety-disable`, `/supersafety-reset`
  - Flag: `--no-supersafety`
  - Session state: `autoApprovedCategories`, `autoApprovedTools`, `allOtherToolsApproved`

## Configuration

Default config (all features enabled, Claude Code style):

```json
{
  "enabled": true,
  "approvalTimeoutSeconds": 120,
  "nonInteractive": "deny",
  "bash": {
    "enabled": true,
    "checkProjectFolder": true,
    "tools": ["bash", "powershell"],
    "extraDestructivePatterns": [],
    "sandbox": {
      "enabled": true,
      "boxName": "DefaultBox",
      "startPath": null
    }
  },
  "fileOperations": {
    "enabled": true,
    "outsideProjectOnly": true,
    "tools": ["write", "edit", "bash"],
    "allowedPaths": []
  },
  "otherTools": {
    "enabled": true,
    "include": [],
    "exclude": ["read", "grep", "find", "ls", "ask_user_question"],
    "sessionApprovals": true,
    "allowAllToolsApproval": true,
    "maxArgPreview": 400
  }
}
```

Key flags:
- Config precedence is the extension's own feature (pi only has `.pi/settings.json` for its own settings): defaults < `~/.pi/agent/extensions/supersafety.json` < `<ctx.cwd>/.pi/supersafety.json`. No upward directory search.
- `bash.checkProjectFolder: true` → ALL shell commands need approval (Claude Code style)
- `bash.checkProjectFolder: false` → Only destructive commands (`rm -rf`, `sudo`, `format`, …) need approval
- `fileOperations.outsideProjectOnly: true` → Only paths outside the project directory need approval
- `fileOperations.outsideProjectOnly: false` → ALL file writes/edits need approval
- `otherTools.enabled: true` → codemode / web_fetch / MCP / unknown tools need approval too
- `otherTools.include` empty → gate every unhandled tool; `otherTools.exclude` (and the tools handled by the shell/file rules) never prompt through this gate
- `nonInteractive: "deny"` → `pi -p`, JSON and SDK runs block instead of prompting; `"allow"` skips prompts

## Destructive Detection

Per-segment rules (any hit flags the whole line): `rm` with `r`/`f`/`--recursive`/`--force`, `del|erase|rd|rmdir` with `/s|/q`, `Remove-Item -Recurse|-Force`, `find -delete`, `format|mkfs|diskpart|fdisk`, `shutdown|reboot|halt|poweroff`, `sudo`/`doas`, `chmod|chown 777`, `kill -9|-s KILL`, `taskkill /F`, `pkill`, `killall`, `dd`, `prune`, `git clean -f/-d`, `reset --hard`, `push|pull|merge --force`, `checkout|restore|switch .`, `stash drop|clear`, `branch -D`, `rebase`, `gc --prune`, shell interpreters with `-c`/`/c`/`-Command`, `reg delete|add`, `make clean`, `truncate`, `mv --force`. Add your own with `bash.extraDestructivePatterns`.

## Development Workflow

### Git

- Git is already configured globally (commit signing, user settings, etc.)
- Remote: `origin` → `git@github.com:zenforic/pi-supersafety.git`
- **`main`** — Stable releases, mirrored to `origin/main`
- **`dev`** — Feature work and experimentation

### Branching Strategy

1. Start feature work on `dev`
2. When a feature is complete and tested, merge `dev` → `main`
3. Push both branches to keep the remote in sync:

```bash
git checkout dev
# ... make changes, commit ...
git checkout main
git merge dev
git push origin main
git checkout dev
git push origin dev
```

### Publishing to npm

```bash
npm publish --access public   # prepublishOnly runs typecheck + tests
```

Installable after publishing via:
```bash
pi install npm:pi-supersafety
```

### Testing

```bash
npm install          # typescript, jiti, @types/node (dev only)
npm run typecheck    # tsc --noEmit against the pi 1.x type declarations
npm test             # test/command.test.ts, test/tools.test.ts, test/smoke.test.mjs
npm run check        # both
```

- `node test/*.ts` works without a build step: Node 23.6+ strips types natively (the `.ts` files under `test/` import `../command.ts` with the extension).
- `test/smoke.test.mjs` loads `index.ts` with `jiti` (the same loader pi uses), drives `session_start`, `tool_call` and `user_bash` with a stub `ExtensionAPI`, and points `HOME`/`USERPROFILE` at a temp dir so your real `supersafety.json` does not affect assertions.
- Dev `node_modules/@earendil-works/*` are symlinks/junctions to the installed pi release (`~/.pi/agent/install/releases/<version>/node_modules/@earendil-works`) so typecheck resolves the real pi types without pulling the packages from npm.

Manual runs:

```bash
pi -e "./index.ts"                      # with auto-discovered extensions too
pi -ne -e ./index.ts                    # only this copy (avoids --no-supersafety flag clash)
pi -ne -e ./index.ts --no-session -p "hi"   # headless: no UI ⇒ nonInteractive applies
```

Or install to global extensions for auto-discovery:
```
~/.pi/agent/extensions/pi-supersafety/
```

### Key Implementation Notes

- The extension uses `jiti` for TypeScript loading — no compilation needed
- Relative imports are extension-less (`./config`) because jiti resolves them; test files use `../command.ts` because plain Node does not
- The `tool_call` handler order matters: shell tools → file tools → generic `otherTools` gate. `write`/`edit` and anything listed in `fileOperations.tools` never reach the generic gate; `otherTools.exclude` is checked first
- Handler ordering is also why removing `write` from `fileOperations.tools` pushes it into the generic gate (unless excluded)
- In parallel tool mode pi still preflights sibling calls sequentially, so two approval dialogs never overlap
- `tool_call` handlers that throw block the tool (fail-safe), so all parsing code tolerates malformed input
- The `tool_call` event handler mutates `event.input.command` in-place for sandboxed execution
- The `user_bash` handler wraps `createLocalBashOperations()` to inject sandboxing; denial returns a `{ result: … }` directly
- Denials send the user's reason with `pi.sendUserMessage(reason, { deliverAs: "steer" })` so the agent sees it immediately
- Path resolution strips leading `@` (some LLMs prepend `@` to paths)
- `isInsideProject()` uses directory-boundary matching to avoid false positives
- `config.otherTools.maxArgPreview: 0` hides arguments entirely (keeps dialogs short)
- Status bar shows active protections plus session approvals: `🛡️ Supersafety: bash, files, tools, sandbox(AgentBox) · ✓git ✓codemode`

### Sandboxing Implementation

The bash tool uses Git Bash (`/usr/bin/bash`), which requires special handling for Sandboxie:

- **Path conversion** — Windows paths (`C:\Program Files\...`) are converted to Git Bash native format (`/c/Program Files/...`) so bash can resolve them
- **`MSYS_NO_PATHCONV=1`** — Must be set to prevent Git Bash's MSYS layer from converting Start.exe flags like `/wait` into bogus paths (e.g. `/wait` → `C:/Program Files/Git/wait`)
- **Shell detection** — `needsShell()` (in `command.ts`) checks for separators, redirects, expansion and subshells on the split segments. Simple commands (e.g. `notepad.exe`) run directly through Start.exe (no cmd window flash); shell-heavy commands get `cmd.exe /c` for bash or `powershell.exe -NoProfile -Command` for powershell
- **`wrapForSandbox()`** (in `index.ts`) is the wrapper actually used by the extension; `wrapWithSandbox()` in `sandbox.ts` is the equivalent standalone version for `execCommand()`
- **Chained one-liners** — Because segmentation and `needsShell()` share one implementation, `cd out && rm -rf build` is never handed to Start.exe without an interpreter
- **Sandboxie-Plus** — The config `startPath` must point to the correct install (`Sandboxie-Plus\Start.exe`, not just `Sandboxie\Start.exe`)
