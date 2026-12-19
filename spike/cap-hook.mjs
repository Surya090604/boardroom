#!/usr/bin/env node
// Boardroom budget guard: a Claude Code PreToolUse hook.
// Counts every tool call a department makes. Once the department is over its
// allowance, it blocks the call and stops the session.
//
// Settings: BOARDROOM_CAP_FILE (counter file) and BOARDROOM_MAX_TOOL_CALLS,
// both set by the runner in the environment that Claude Code passes to hooks.

import { readFileSync, writeFileSync, existsSync } from "node:fs";

const capFile = process.env.BOARDROOM_CAP_FILE;
const max = Number(process.env.BOARDROOM_MAX_TOOL_CALLS || "0");
if (!capFile || !max) process.exit(0); // not a Boardroom run: allow everything

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {
  /* ignore bad input */
}

const state = existsSync(capFile) ? JSON.parse(readFileSync(capFile, "utf8")) : { calls: 0, blocked: 0, tools: [] };
if (state.calls >= max) {
  state.blocked += 1;
  writeFileSync(capFile, JSON.stringify(state));
  const reason = `Boardroom budget reached: this department used all ${max} of its tool calls.`;
  process.stdout.write(
    JSON.stringify({
      continue: false,
      stopReason: reason,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    })
  );
  process.exit(0);
}

state.calls += 1;
state.tools.push(input.tool_name || "?");
writeFileSync(capFile, JSON.stringify(state));
process.exit(0);
