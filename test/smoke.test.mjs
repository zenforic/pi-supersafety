/**
 * Smoke test: load index.ts through jiti (like pi does) and drive the
 * registered handlers with a stub ExtensionAPI.
 *
 * Run with:  node test/smoke.test.mjs
 */

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const extensionPath = join(here, "..", "index.ts");

// Isolate config: point HOME/USERPROFILE at an empty temp dir so the real
// ~/.pi/agent/extensions/supersafety.json does not influence the assertions.
const fakeHome = mkdtempSync(join(tmpdir(), "supersafety-home-"));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;

let createJiti;
try {
  ({ createJiti } = await import("jiti"));
} catch {
  console.log("(jiti not installed — skipping smoke test; run `npm install` first)");
  process.exit(0);
}

const jiti = createJiti(import.meta.url, { interopDefault: true });

// ---------------------------------------------------------------------------
// Stub pi extension runtime
// ---------------------------------------------------------------------------

function createStubPi() {
  const events = new Map();
  const commands = new Map();
  const flags = new Map();
  const sent = [];
  return {
    events,
    commands,
    sent,
    registerFlag(name, options) {
      flags.set(name, options);
    },
    getFlag(name) {
      return flags.get(name)?.default ?? false;
    },
    on(event, handler) {
      events.set(event, handler);
    },
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
    async sendUserMessage(message, options) {
      sent.push({ message, options });
    },
  };
}

function createStubCtx(cwd, { hasUI = false } = {}) {
  const notices = [];
  const statuses = [];
  return {
    notices,
    statuses,
    ctx: {
      hasUI,
      mode: hasUI ? "tui" : "print",
      cwd,
      ui: {
        notify: (message) => notices.push(message),
        setStatus: (key, text) => statuses.push([key, text]),
        setWidget: () => {},
        theme: { fg: (_c, s) => s, bold: (s) => s },
        custom: async () => undefined,
      },
      sessionManager: {},
      modelRegistry: {},
    },
  };
}

function projectWithConfig(config) {
  const dir = mkdtempSync(join(tmpdir(), "supersafety-project-"));
  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(join(dir, ".pi", "supersafety.json"), JSON.stringify(config, null, 2));
  return dir;
}

// ---------------------------------------------------------------------------
// Load + register
// ---------------------------------------------------------------------------

const mod = await jiti.import(extensionPath);
const activate = mod.default ?? mod;
assert.equal(typeof activate, "function", "extension exports a default activate function");

const pi = createStubPi();
await activate(pi);

assert.ok(pi.events.has("tool_call"), "registers tool_call handler");
assert.ok(pi.events.has("user_bash"), "registers user_bash handler");
assert.ok(pi.events.has("session_start"), "registers session_start handler");
assert.ok(pi.events.has("resources_discover"), "registers resources_discover handler");
for (const command of ["supersafety", "supersafety-enable", "supersafety-disable", "supersafety-reset"]) {
  assert.ok(pi.commands.has(command), `registers /${command}`);
}
console.log("✓ registers events, commands and the --no-supersafety flag");

const resources = await pi.events.get("resources_discover")({ cwd: process.cwd(), reason: "startup" }, {});
assert.ok(Array.isArray(resources.skillPaths) && resources.skillPaths.length === 1, "provides the bundled skill path");
console.log("✓ resources_discover returns the Sandboxie skill path");

// ---------------------------------------------------------------------------
// Default config (no project file): everything gated, no UI ⇒ deny
// ---------------------------------------------------------------------------

const plain = projectWithConfig({});
let stub = createStubCtx(plain);
await pi.events.get("session_start")({ reason: "startup" }, stub.ctx);
assert.ok(stub.statuses.some(([key]) => key === "supersafety"), "status bar is set on session_start");

const toolCall = pi.events.get("tool_call");

let result = await toolCall({ toolName: "bash", toolCallId: "t1", input: { command: "ls" } }, stub.ctx);
assert.deepEqual(result, { block: true, reason: "Command denied by user" }, "bash needs approval by default");

result = await toolCall({ toolName: "bash", toolCallId: "t2", input: { command: "cd out && rm -rf build" } }, stub.ctx);
assert.equal(result?.block, true, "chained bash needs approval");

result = await toolCall({ toolName: "read", toolCallId: "t3", input: { path: "README.md" } }, stub.ctx);
assert.equal(result, undefined, "read is not gated by default");

result = await toolCall({ toolName: "codemode", toolCallId: "t4", input: { code: "return 1" } }, stub.ctx);
assert.equal(result?.block, true, "codemode is gated by the other-tools rule");
assert.match(result.reason, /codemode denied/, "denial reason names the tool");

result = await toolCall({ toolName: "web_fetch", toolCallId: "t5", input: { url: "https://example.com" } }, stub.ctx);
assert.equal(result?.block, true, "web_fetch is gated by the other-tools rule");

result = await toolCall({ toolName: "mcp__rea__decompile", toolCallId: "t6", input: { target: "a.dll" } }, stub.ctx);
assert.equal(result?.block, true, "MCP tools are gated by the other-tools rule");

result = await toolCall({ toolName: "brand_new_tool", toolCallId: "t7", input: { anything: 1 } }, stub.ctx);
assert.equal(result?.block, true, "unknown future tools are gated (agnostic default)");

result = await toolCall({ toolName: "write", toolCallId: "t8", input: { path: "README.md", content: "x" } }, stub.ctx);
assert.equal(result, undefined, "write inside the project is allowed by default");

result = await toolCall({ toolName: "write", toolCallId: "t9", input: { path: "C:\\Windows\\Temp\\x.txt", content: "x" } }, stub.ctx);
assert.equal(result?.block, true, "write outside the project needs approval");
console.log("✓ default configuration gates bash, other tools and outside-project writes");

// ---------------------------------------------------------------------------
// opt-out config: otherTools disabled + read-only tools gated
// ---------------------------------------------------------------------------

const tuned = projectWithConfig({
  bash: { checkProjectFolder: false },
  otherTools: { enabled: false },
  fileOperations: { tools: ["write", "edit", "read"], outsideProjectOnly: false },
});
stub = createStubCtx(tuned);
await pi.events.get("session_start")({ reason: "startup" }, stub.ctx);

result = await toolCall({ toolName: "codemode", toolCallId: "u1", input: { code: "return 1" } }, stub.ctx);
assert.equal(result, undefined, "otherTools.enabled=false stops generic tool prompts");

result = await toolCall({ toolName: "bash", toolCallId: "u2", input: { command: "git status && npm test" } }, stub.ctx);
assert.equal(result, undefined, "non-destructive chained one-liner passes in smart mode");

result = await toolCall({ toolName: "bash", toolCallId: "u3", input: { command: "git status && rm -rf dist" } }, stub.ctx);
assert.equal(result?.block, true, "destructive segment inside a one-liner still prompts");

result = await toolCall({ toolName: "read", toolCallId: "u4", input: { path: "README.md" } }, stub.ctx);
assert.equal(result?.block, true, "read is gated once it is listed in fileOperations.tools");
console.log("✓ config toggles behave (opt-out, smart mode, read-only gating)");

// ---------------------------------------------------------------------------
// nonInteractive: "allow" lets everything through when there is no UI
// ---------------------------------------------------------------------------

const headless = projectWithConfig({ nonInteractive: "allow" });
stub = createStubCtx(headless);
await pi.events.get("session_start")({ reason: "startup" }, stub.ctx);

result = await toolCall({ toolName: "bash", toolCallId: "v1", input: { command: "rm -rf /tmp/x" } }, stub.ctx);
assert.equal(result, undefined, 'nonInteractive "allow" runs bash without a dialog');

result = await toolCall({ toolName: "codemode", toolCallId: "v2", input: { code: "return 1" } }, stub.ctx);
assert.equal(result, undefined, 'nonInteractive "allow" runs other tools without a dialog');

result = await toolCall({ toolName: "write", toolCallId: "v3", input: { path: "C:\\Windows\\Temp\\x.txt", content: "x" } }, stub.ctx);
assert.equal(result, undefined, 'nonInteractive "allow" runs outside-project writes');
console.log("✓ nonInteractive: \"allow\" skips prompts in headless runs");

// ---------------------------------------------------------------------------
// user_bash
// ---------------------------------------------------------------------------

stub = createStubCtx(plain);
await pi.events.get("session_start")({ reason: "startup" }, stub.ctx);
const userBash = pi.events.get("user_bash");
const userResult = await userBash({ command: "rm -rf /tmp/scratch", excludeFromContext: false, cwd: plain }, stub.ctx);
assert.equal(userResult?.result?.exitCode, 1, "! commands are denied without UI");
console.log("✓ user_bash blocks when no UI is available");

console.log("\nsmoke test passed");
