#!/usr/bin/env node
// A stand-in for `claude -p --output-format stream-json`, for tests.
// FAKE_MODE: good | liar | runaway | ratelimit
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const prompt = readFileSync(0, "utf8");
const mode = process.env.FAKE_MODE || "good";
const dir = (prompt.match(/saved inside (company\/artifacts\/[a-z0-9-]+)\//) || [])[1] || "company/artifacts/x";
const task = (prompt.match(/- \[(t\d+)\]/) || [])[1] || "t1";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const status = (files) =>
  "Done.\n```boardroom-status\n" +
  JSON.stringify({ done: [{ task, artifacts: files, summary: "wrote it" }], next: "keep going", blocked: "", needs_board: mode === "good" ? "approve the pricing" : "", new_tasks: [{ title: "Follow-up task", acceptance: "a file" }] }) +
  "\n```";
const result = (text) =>
  out({ type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.123, result: text, modelUsage: { s: { inputTokens: 10, outputTokens: 200, cacheReadInputTokens: 25000, cacheCreationInputTokens: 3000 } } });

if (mode === "good") {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plan.md"), "# Plan\n");
  out({ type: "assistant", message: { id: "m1", usage: { output_tokens: 100 }, content: [{ type: "tool_use", name: "Write" }] } });
  result(status([`${dir}/plan.md`]));
} else if (mode === "liar") {
  out({ type: "assistant", message: { id: "m1", usage: { output_tokens: 100 }, content: [{ type: "text", text: "hi" }] } });
  result(status([`${dir}/missing.md`]));
} else if (mode === "ratelimit") {
  process.stderr.write("Claude usage limit reached. Your limit resets at 5pm.\n");
  result("Claude usage limit reached");
} else if (mode === "runaway") {
  let i = 0;
  const t = setInterval(() => {
    i++;
    out({ type: "assistant", message: { id: `m${i}`, usage: { output_tokens: 50, cache_read_input_tokens: 1000 }, content: [{ type: "tool_use", name: "Write" }] } });
    if (i > 200) clearInterval(t);
  }, 20);
}
