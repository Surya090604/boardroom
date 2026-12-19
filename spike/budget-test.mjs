#!/usr/bin/env node
// Boardroom Phase 0: budget test.
// Runs a few small headless Claude Code jobs on your own Claude plan login
// and records how much usage each one takes. No API key, no extra cost.
//
// Usage: node spike/budget-test.mjs [--model sonnet] [--rounds 3]
// Output: spike/results/ledger.jsonl and spike/results/summary.md

import { spawnSync } from "node:child_process";
import { mkdirSync, appendFileSync, writeFileSync, mkdtempSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "results");
mkdirSync(outDir, { recursive: true });
const ledgerPath = join(outDir, "ledger.jsonl");

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const MODEL = opt("model", "sonnet");
const ROUNDS = Number(opt("rounds", "3"));

if (process.env.ANTHROPIC_API_KEY) {
  console.error("ANTHROPIC_API_KEY is set, so this would bill the API instead of your Claude plan.");
  console.error("Unset it first, then run again.");
  process.exit(1);
}

// Each test is one "department task" with a turn cap.
const tests = [
  {
    id: "tiny",
    why: "Baseline: smallest possible task",
    maxTurns: 2,
    prompt: "Reply with exactly the word READY and nothing else.",
  },
  {
    id: "artifact",
    why: "Typical department task that must produce a file",
    maxTurns: 8,
    prompt:
      "You are the Marketing department of a new startup that sells a booking app for dentists. " +
      "Write a one-page launch plan to the file launch-plan.md in the current folder (headline, 3 channels, first-week schedule). " +
      "Then reply with one line saying what you wrote.",
  },
  {
    id: "turn-cap",
    why: "Checks that --max-turns really stops a task that wants more turns",
    maxTurns: 3,
    prompt:
      "Create 10 separate files named note-1.md to note-10.md, one per tool call, each with a different startup idea. " +
      "Do not combine them into one call.",
  },
];

function runOne(test, round) {
  const work = mkdtempSync(join(tmpdir(), `boardroom-${test.id}-`));
  const started = Date.now();
  // The prompt goes in on stdin, not as an argument. On Windows, claude is a
  // .cmd shim that needs shell: true, and the shell splits an argument with
  // spaces into words, so `-p "<prompt>"` would only pass the first word.
  // Every argument below is free of spaces, so it survives the shell intact.
  const res = spawnSync(
    "claude",
    [
      "-p",
      "--output-format", "json",
      "--model", MODEL,
      "--max-turns", String(test.maxTurns),
      "--permission-mode", "acceptEdits",
      "--allowedTools", "Write,Edit,Read",
    ],
    {
      cwd: work,
      input: test.prompt,
      encoding: "utf8",
      timeout: 10 * 60 * 1000,
      maxBuffer: 50 * 1024 * 1024,
      shell: process.platform === "win32",
    }
  );
  const wallMs = Date.now() - started;
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    /* not JSON */
  }
  const modelUsage = json?.modelUsage ? Object.values(json.modelUsage) : [];
  const sum = (k) => modelUsage.reduce((a, m) => a + (m[k] || 0), 0);
  const row = {
    at: new Date().toISOString(),
    test: test.id,
    round,
    model: MODEL,
    maxTurns: test.maxTurns,
    exitCode: res.status,
    subtype: json?.subtype ?? null,
    isError: json?.is_error ?? null,
    numTurns: json?.num_turns ?? null,
    costUsdNotional: json?.total_cost_usd ?? null,
    inputTokens: sum("inputTokens") || json?.usage?.input_tokens || 0,
    outputTokens: sum("outputTokens") || json?.usage?.output_tokens || 0,
    cacheReadTokens: sum("cacheReadInputTokens") || json?.usage?.cache_read_input_tokens || 0,
    cacheWriteTokens: sum("cacheCreationInputTokens") || json?.usage?.cache_creation_input_tokens || 0,
    wallMs,
    artifactWritten: test.id === "artifact" ? existsSync(join(work, "launch-plan.md")) : null,
    filesWritten: readdirSync(work).length,
    workDir: work,
    reply: typeof json?.result === "string" ? json.result.slice(0, 1000) : null,
    permissionDenials: (json?.permission_denials || []).map((d) => d.tool_name || d.toolName || String(d)),
    stdoutHead: json ? null : (res.stdout || "").slice(0, 500),
    rateLimited: /rate.?limit|usage limit|limit reached/i.test((res.stderr || "") + (json?.result || "")),
    error: res.error ? String(res.error.message) : null,
    stderrTail: (res.stderr || "").slice(-300),
  };
  appendFileSync(ledgerPath, JSON.stringify(row) + "\n");
  return row;
}

const rows = [];
outer: for (let r = 1; r <= ROUNDS; r++) {
  for (const t of tests) {
    process.stdout.write(`round ${r} · ${t.id} ... `);
    const row = runOne(t, r);
    rows.push(row);
    if (row.error) {
      console.log(`could not run claude: ${row.error}`);
      break outer;
    }
    console.log(
      `${row.subtype ?? "no-json"} · turns ${row.numTurns} · in ${row.inputTokens} out ${row.outputTokens} · ` +
        `cache ${row.cacheReadTokens} · ~$${row.costUsdNotional ?? "?"} (notional) · files ${row.filesWritten} · ${row.wallMs}ms`
    );
    if (row.reply) console.log(`    reply: ${row.reply.split("\n")[0].slice(0, 160)}`);
    if (row.permissionDenials.length) console.log(`    permission denied: ${row.permissionDenials.join(", ")}`);
    if (row.rateLimited) {
      console.log("Hit the plan's usage limit. Stopping here; results so far are saved.");
      break outer;
    }
  }
}

const by = (id) => rows.filter((x) => x.test === id);
const avg = (xs, k) => (xs.length ? xs.reduce((a, x) => a + (Number(x[k]) || 0), 0) / xs.length : 0);
const lines = ["# Boardroom budget test", "", `Model: ${MODEL} · rounds: ${ROUNDS} · ${new Date().toISOString()}`, ""];
lines.push(
  "| test | runs | avg turns | avg output tokens | avg cache-read tokens | avg notional $ | avg files | turn cap held | artifact | permission denials |",
  "|---|---|---|---|---|---|---|---|---|---|"
);
for (const t of tests) {
  const xs = by(t.id);
  const capHeld = xs.every((x) => (x.numTurns ?? 0) <= t.maxTurns + 1);
  const art = t.id === "artifact" ? `${xs.filter((x) => x.artifactWritten).length}/${xs.length}` : "-";
  lines.push(
    `| ${t.id} | ${xs.length} | ${avg(xs, "numTurns").toFixed(1)} | ${avg(xs, "outputTokens").toFixed(0)} | ` +
      `${avg(xs, "cacheReadTokens").toFixed(0)} | ${avg(xs, "costUsdNotional").toFixed(4)} | ${avg(xs, "filesWritten").toFixed(1)} | ` +
      `${capHeld ? "yes" : "NO"} | ${art} | ${xs.reduce((a, x) => a + x.permissionDenials.length, 0)} |`
  );
}
lines.push("", "## Replies (first line of each)", "");
for (const x of rows) lines.push(`- ${x.test} r${x.round}: ${(x.reply || x.stdoutHead || "(none)").split("\n")[0].slice(0, 200)}`);
lines.push("", `Rate limited during run: ${rows.some((x) => x.rateLimited) ? "yes" : "no"}`);
lines.push("", "Also note your usage % before and after (run /usage in Claude Code), so we can turn tokens into credits.");
writeFileSync(join(outDir, "summary.md"), lines.join("\n") + "\n");
console.log(`\nSaved ${ledgerPath} and ${join(outDir, "summary.md")}`);
