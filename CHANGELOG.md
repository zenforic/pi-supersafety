# Changelog

All notable changes to `pi-supersafety` are documented here.

## [Unreleased]

### Changed

- **Tickable session approvals** — "Allow All `<category>` Commands" (and the tool dialog's "Allow All `<tool>` Calls" / "Allow All Other Tools") are now `[ ]`/`[x]` checkboxes. `Space`/`Enter`/number ticks a box; `Allow` (or `Run Sandboxed`) confirms and applies every ticked box at once, so a piped line like `cat x | wc -l` can approve `cat` **and** `wc` in one step.
- **Session approvals only offer the holdouts** — categories already auto-approved for the session are filtered out of the dialog's checkbox list, so e.g. `echo hi | wc -c` after approving `echo` shows only `[ ] Allow All wc Commands`.
- **Clearer destructive note** — the dialog warning now reads `destructive: rm` / `destructive: find-delete (find)` instead of the redundant `rm (rm)`.

### Fixed

- `rm` (and Windows `del`/`erase`/`rd`/`rmdir`/`copy`/`move`/`md`) were missing from the known categories, so a plain `rm file.txt` was mislabelled "unrecognised command" and offered no "Allow All rm Commands" option. Destructive variants (`rm -rf`) still always prompt.

## [1.1.0] - 2026-12-01

### Changed

- **New module scope** — the extension now imports `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` instead of the retired `@mariozechner/*` packages, and `package.json` declares those as the peer dependencies. Requires pi 1.x (use 1.0.1 for pi 0.x).
- **Chain-aware command handling** — commands are split into segments on unquoted `;`, newline, `&&`, `||`, `|`, `|&` and background `&` (quotes, `$(…)`, `(…)` groups and `2>&1`/`&>` redirections stay intact). Destructive detection, category auto-approval and the dialog preview now all see every command in a one-liner such as `cd out && rm -rf build; echo done`.
- **Auto-approval is safer** — "Allow All `<category>` Commands" only skips prompts when *all* segments of the line belong to approved categories and nothing in the line is destructive.
- **`EditorTheme` compatibility** — the reason input supplies the `selectList` theme that pi 1.x requires, and dialogs report `blocked: { kind: "permission" }` so terminals know pi is waiting on you.
- Approval dialogs support `1`–`9` option shortcuts, a live timeout (`approvalTimeoutSeconds`, default 120s, auto-deny) and show each chained command segment plus the reason the line was flagged.
- Fixed `ctx.ui.notify(…, "success")` (not a valid level) in `/supersafety-enable`.
- Fixed sandbox wrapping detection: chained/piped commands reliably get the `cmd.exe /c` (bash) or `powershell.exe -Command` wrapper, simple commands run directly.

### Added

- **`otherTools` approval gate** — a tool-name agnostic rule for everything else pi can run: `codemode`, `tool_search`, `web_search`, `web_fetch`, MCP tools (`mcp__server__tool`) and tools registered by other extensions, including ones that do not exist yet. Options: `enabled`, `include`/`exclude` wildcard patterns, `sessionApprovals` ("Allow All `<tool>` Calls"), `allowAllToolsApproval` ("Allow All Other Tools") and `maxArgPreview`. Enabled by default; read-only built-ins and `ask_user_question` are excluded by default.
- **`nonInteractive`** — `"deny"` (default, fail-safe) or `"allow"` decides what happens in `pi -p`, JSON and SDK runs where no dialog can be shown.
- **`bash.tools`** — tool names treated as shell commands, so `powershell` (or your own shell-like tool) is gated and sandboxed like `bash`.
- **`bash.extraDestructivePatterns`** — user-supplied regexes that flag additional commands.
- More destructive patterns: `find -delete`, `git reset --hard` / `push --force` / `clean -fd` / `stash drop` / `rebase`, `docker … prune`, `bash|sh|cmd|powershell -c/-Command`, `taskkill /F`, `pkill`, `killall`, `Remove-Item -Recurse/-Force`, `dd`, `truncate`, `reg delete`, `make clean`, `mv --force`.
- `fileOperations.tools` accepts `read`, `grep`, `find`, `ls` (and any custom tool with a `path` argument) so read-only calls can be gated too; multiple path arguments are detected.
- `/supersafety-reset` clears session auto-approvals, and `/supersafety` now lists them.
- Status bar shows the active protections plus a compact list of session auto-approvals.
- Tests: `test/command.test.ts` (segmenting, destructive rules, categories), `test/tools.test.ts` (tool patterns, previews, path extraction), `test/smoke.test.mjs` (loads the extension through jiti and drives the real handlers). `npm run check` runs typecheck + tests.

## [1.0.1] - 2026-04-29

- Initial published version: bash/`!` command approval with Sandboxie "Run Sandboxed", project-outside file operation gating, global + project config, `/supersafety*` commands and the bundled `sandboxie-boxing` skill.
