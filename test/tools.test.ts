/**
 * Tests for tool-agnostic helpers (config matching + call previews)
 *
 * Run with:  node test/tools.test.ts
 */

import { matchesToolPattern } from "../config.ts";
import { describeToolSource, extractPaths, summarizeToolInput } from "../preview.ts";

let failures = 0;
let checks = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  checks++;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failures++;
    console.log(`  ✗ ${label}\n      expected ${e}\n      actual   ${a}`);
  }
}

console.log("\nmatchesToolPattern");
check("exact name", matchesToolPattern("codemode", ["codemode"]), true);
check("exact miss", matchesToolPattern("codemode", ["web_fetch"]), false);
check("trailing wildcard", matchesToolPattern("mcp__rea__read_artifact", ["mcp__*"]), true);
check("leading wildcard", matchesToolPattern("pi_web_fetch", ["*fetch"]), true);
check("middle wildcard", matchesToolPattern("mcp__rea__x", ["mcp__*__x"]), true);
check("star matches all", matchesToolPattern("anything", ["*"]), true);
check("case-insensitive", matchesToolPattern("Web_Fetch", ["web_*"]), true);
check("plain name does not substring-match", matchesToolPattern("web_fetcher", ["web_fetch"]), false);

console.log("\nsummarizeToolInput");
check(
  "codemode script",
  summarizeToolInput("codemode", { code: "await tools.bash({ command: 'ls' })" }, 400),
  ["  code: await tools.bash({ command: 'ls' })"],
);
check(
  "web_fetch url + raw",
  summarizeToolInput("web_fetch", { url: "https://example.com", raw: false }, 400),
  ["  url: https://example.com", "  raw: false"],
);
check(
  "multi-line code collapses",
  summarizeToolInput("codemode", { code: "const a = 1;\nconst b = 2;" }, 400),
  ["  code: const a = 1; const b = 2;"],
);
check(
  "truncation adds ellipsis",
  summarizeToolInput("codemode", { code: "x".repeat(30) }, 10),
  [`  code: ${"x".repeat(10)} …`],
);
check(
  "no arguments",
  summarizeToolInput("dyn", {}, 400),
  ["  (no arguments)"],
);
check(
  "array of records uses their question/label for the preview",
  summarizeToolInput("ask_user_question", { questions: [{ question: "Which auth method?" }] }, 400),
  ["  questions: Which auth method?"],
);
check(
  "records without a label field fall back to JSON, truncated",
  summarizeToolInput("some_tool", { items: [{ foo: "bar" }] }, 400),
  ['  items: {"foo":"bar"}'],
);
check(
  "string array renders inline",
  summarizeToolInput("some_tool", { files: ["a.ts", "b.ts"] }, 400),
  ["  files: a.ts, b.ts"],
);

console.log("\ndescribeToolSource");
check("mcp tool", describeToolSource("mcp__rea__decompile"), "MCP tool · rea");
check("mcp server only", describeToolSource("mcp__rea"), "MCP tool · rea");
check("codemode", describeToolSource("codemode"), "built-in tool");
check("unknown tool defaults to extension", describeToolSource("subagent"), "extension tool");

console.log("\nextractPaths");
check("write path", extractPaths({ path: "out/a.txt", content: "x" }), ["out/a.txt"]);
check("read @-prefixed path", extractPaths({ path: "@src/a.ts" }), ["@src/a.ts"]);
check("paths array", extractPaths({ paths: ["a.ts", "b.ts"] }), ["a.ts", "b.ts"]);
check("edits array is not a path", extractPaths({ path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }), ["a.ts"]);
check("no paths", extractPaths({ query: "cat" }), []);

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.log(`${failures} FAILURE(S)`);
  process.exit(1);
}
