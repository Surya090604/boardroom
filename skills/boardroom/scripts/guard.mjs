#!/usr/bin/env node
// Boardroom guard: a Claude Code PreToolUse hook, attached only to department runs.
//
// 1. Budget: counts the department's tool calls. Once it's out of allowance,
//    it blocks the call and stops the session.
// 2. Safety: Write and Edit only inside the department's own folder.
//
// The runner sets BOARDROOM_CAP_FILE, BOARDROOM_MAX_TOOL_CALLS and
// BOARDROOM_WRITE_ROOT in the environment that Claude Code passes to hooks.
// Outside a Boardroom run those are unset and the guard allows everything.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";

const capFile = process.env.BOARDROOM_CAP_FILE;
const max = Number(process.env.BOARDROOM_MAX_TOOL_CALLS || "0");
const writeRoot = process.env.BOARDROOM_WRITE_ROOT;
if (!capFile) process.exit(0);

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {
  /* ignore bad input */
}

function deny(reason, stop) {
  const out = {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
  };
  if (stop) Object.assign(out, { continue: false, stopReason: reason });
  process.stdout.write(JSON.stringify(out));
  process.exit(0);
}

const state = existsSync(capFile) ? JSON.parse(readFileSync(capFile, "utf8")) : { calls: 0, blocked: 0, outside: 0, tools: [] };
const save = () => writeFileSync(capFile, JSON.stringify(state));

if (max && state.calls >= max) {
  state.blocked += 1;
  save();
  deny(`Boardroom budget reached: this department used all ${max} of its tool calls for this run. Stop now and write your status block.`, true);
}

const tool = input.tool_name || "?";
// Departments never get a shell (the runner also disallows these tools).
if (tool === "Bash" || tool === "PowerShell") {
  state.shell = (state.shell || 0) + 1;
  save();
  deny("Boardroom: departments can't run shell commands. Write a file instead, and list anything that needs a command under needs_board.", false);
}
if (writeRoot && (tool === "Write" || tool === "Edit" || tool === "MultiEdit" || tool === "NotebookEdit")) {
  const p = input.tool_input?.file_path || input.tool_input?.notebook_path || "";
  const abs = isAbsolute(p) ? p : resolve(input.cwd || process.cwd(), p);
  const rel = relative(resolve(writeRoot), abs);
  if (!p || rel.startsWith("..") || isAbsolute(rel)) {
    state.outside += 1;
    save();
    deny(`Boardroom: this department may only write inside ${writeRoot}. Save the file there instead.`, false);
  }
}

state.calls += 1;
state.tools.push(tool);
save();
process.exit(0);
