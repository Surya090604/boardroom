#!/usr/bin/env node
// Boardroom Phase 0: budget test.
// Runs a few small headless Claude Code jobs on your own Claude plan login
// and records how much usage each one takes. No API key, no extra cost.
//
// Run 1 showed that `--max-turns` does not hold, so this version tests two
// caps of our own:
//   hook:     a PreToolUse hook (cap-hook.mjs) counts tool calls and, once
//             a department is over its allowance, blocks the call and stops
//             the session.
//   watchdog: the runner reads Claude's live event stream, counts tool calls
//             and tokens, and kills the process when a limit is passed.
//
// Usage: node spike/budget-test.mjs [--model sonnet] [--rounds 2]
// Output: spike/results/ledger.jsonl and spike/results/summary.md

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, appendFileSync, writeFileSync, mkdtempSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "results");
mkdirSync(outDir, { recursive: true });
const ledgerPath = join(outDir, "ledger.jsonl");
const hookPath = resolve(here, "cap-hook.mjs");
const isWin = process.platform === "win32";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const MODEL = opt("model", "sonnet");
const ROUNDS = Number(opt("rounds", "2"));

if (process.env.ANTHROPIC_API_KEY) {
  console.error("ANTHROPIC_API_KEY is set, so this would bill the API instead of your Claude plan.");
  console.error("Unset it first, then run again.");
  process.exit(1);
}

const TEN_FILES =
  "Create 10 separate files named note-1.md to note-10.md, one per tool call, each with a different startup idea. " +
  "Do not combine them into one call.";

// Each test is one "department task".
//   hookCap:     tool calls allowed by the hook (0 = no hook)
//   watchTools:  watchdog kills the run after this many tool calls (0 = off)
//   watchTokens: watchdog kills the run after this many output tokens (0 = off)
const tests = [
  { id: "tiny", why: "Baseline: smallest possible task", hookCap: 0, watchTools: 0, watchTokens: 0, expectMaxFiles: 0,
    prompt: "Reply with exactly the word READY and nothing else." },
  { id: "artifact", why: "Typical department task that must produce a file", hookCap: 8, watchTools: 0, watchTokens: 0, expectMaxFiles: 99,
    prompt:
      "You are the Marketing department of a new startup that sells a booking app for dentists. " +
      "Write a one-page launch plan to the file launch-plan.md in the current folder (headline, 3 channels, first-week schedule). " +
      "Then reply with one line saying what you wrote." },
  { id: "cap-hook", why: "Hook allows 3 tool calls, the task wants 10", hookCap: 3, watchTools: 0, watchTokens: 0, expectMaxFiles: 3, prompt: TEN_FILES },
  { id: "cap-watchdog", why: "Watchdog kills after 3 tool calls, no hook", hookCap: 0, watchTools: 3, watchTokens: 0, expectMaxFiles: 3, prompt: TEN_FILES },
];

function killTree(child) {
  if (isWin) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
  }
}

function runOne(test, round) {
  return new Promise((done) => {
    const work = mkdtempSync(join(tmpdir(), `boardroom-${test.id}-`));
    const capFile = join(work, ".boardroom-cap.json");
    if (test.hookCap) {
      mkdirSync(join(work, ".claude"), { recursive: true });
      const settings = {
        hooks: {
          PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `node "${hookPath}"` }] }],
        },
      };
      writeFileSync(join(work, ".claude", "settings.json"), JSON.stringify(settings, null, 2));
    }
    const started = Date.now();
    // The prompt goes in on stdin, not as an argument: on Windows, claude is a
    // .cmd shim that needs shell: true, and the shell would split it into words.
    const child = spawn(
      "claude",
      [
        "-p",
        "--output-format", "stream-json",
        "--verbose",
        "--model", MODEL,
        "--permission-mode", "acceptEdits",
        "--allowedTools", "Write,Edit,Read",
      ],
      {
        cwd: work,
        shell: isWin,
        detached: !isWin,
        env: {
          ...process.env,
          BOARDROOM_CAP_FILE: test.hookCap ? capFile : "",
          BOARDROOM_MAX_TOOL_CALLS: String(test.hookCap || ""),
        },
      }
    );
    child.stdin.end(test.prompt);

    let buf = "";
    let stderr = "";
    let result = null;
    let toolCalls = 0;
    const seenMsgs = new Map(); // message id -> usage (deduped: one message can arrive in several events)
    let killedBy = null;
    let spawnError = null;

    const outputTokens = () => [...seenMsgs.values()].reduce((a, u) => a + (u.output_tokens || 0), 0);
    const check = () => {
      if (killedBy) return;
      if (test.watchTools && toolCalls >= test.watchTools) killedBy = `watchdog: ${toolCalls} tool calls`;
      else if (test.watchTokens && outputTokens() >= test.watchTokens) killedBy = `watchdog: ${outputTokens()} output tokens`;
      if (killedBy) killTree(child);
    };

    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === "assistant" && ev.message) {
          const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
          toolCalls += blocks.filter((b) => b.type === "tool_use").length;
          if (ev.message.id && ev.message.usage) seenMsgs.set(ev.message.id, ev.message.usage);
          check();
        } else if (ev.type === "result") {
          result = ev;
        }
      }
    });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", (e) => { spawnError = String(e.message); });
    const timer = setTimeout(() => { killedBy = killedBy || "timeout: 10 minutes"; killTree(child); }, 10 * 60 * 1000);

    child.on("close", (code) => {
      clearTimeout(timer);
      const modelUsage = result?.modelUsage ? Object.values(result.modelUsage) : [];
      const sum = (k) => modelUsage.reduce((a, m) => a + (m[k] || 0), 0);
      const hookState = existsSync(capFile) ? JSON.parse(readFileSync(capFile, "utf8")) : null;
      const files = readdirSync(work).filter((f) => !f.startsWith("."));
      const row = {
        at: new Date().toISOString(),
        test: test.id,
        round,
        model: MODEL,
        exitCode: code,
        subtype: result?.subtype ?? null,
        isError: result?.is_error ?? null,
        numTurns: result?.num_turns ?? null,
        toolCalls,
        costUsdNotional: result?.total_cost_usd ?? null,
        inputTokens: sum("inputTokens"),
        outputTokens: sum("outputTokens") || outputTokens(),
        cacheReadTokens: sum("cacheReadInputTokens"),
        cacheWriteTokens: sum("cacheCreationInputTokens"),
        wallMs: Date.now() - started,
        filesWritten: files.length,
        files,
        artifactWritten: test.id === "artifact" ? existsSync(join(work, "launch-plan.md")) : null,
        hookCap: test.hookCap,
        hookCalls: hookState?.calls ?? null,
        hookBlocked: hookState?.blocked ?? null,
        watchTools: test.watchTools,
        killedBy,
        capHeld: test.expectMaxFiles === 99 ? null : files.length <= test.expectMaxFiles,
        reply: typeof result?.result === "string" ? result.result.slice(0, 1000) : null,
        permissionDenials: (result?.permission_denials || []).map((d) => d.tool_name || String(d)),
        rateLimited: /rate.?limit|usage limit|limit reached/i.test(stderr + (result?.result || "")),
        error: spawnError,
        stderrTail: stderr.slice(-300),
        workDir: work,
      };
      appendFileSync(ledgerPath, JSON.stringify(row) + "\n");
      done(row);
    });
  });
}

const rows = [];
outer: for (let r = 1; r <= ROUNDS; r++) {
  for (const t of tests) {
    process.stdout.write(`round ${r} · ${t.id} ... `);
    const row = await runOne(t, r);
    rows.push(row);
    if (row.error) {
      console.log(`could not run claude: ${row.error}`);
      break outer;
    }
    console.log(
      `${row.subtype ?? (row.killedBy ? "killed" : "no-result")} · tool calls ${row.toolCalls} · files ${row.filesWritten}` +
        ` · out ${row.outputTokens} · cache-read ${row.cacheReadTokens} · ${row.wallMs}ms` +
        (row.capHeld === null ? "" : ` · cap held: ${row.capHeld ? "yes" : "NO"}`)
    );
    if (row.killedBy) console.log(`    stopped by ${row.killedBy}`);
    if (row.hookBlocked) console.log(`    hook blocked ${row.hookBlocked} call(s) after ${row.hookCalls}`);
    if (row.reply) console.log(`    reply: ${row.reply.split("\n")[0].slice(0, 160)}`);
    if (row.rateLimited) {
      console.log("Hit the plan's usage limit. Stopping here; results so far are saved.");
      break outer;
    }
  }
}

const by = (id) => rows.filter((x) => x.test === id);
const avg = (xs, k) => (xs.length ? xs.reduce((a, x) => a + (Number(x[k]) || 0), 0) / xs.length : 0);
const lines = ["# Boardroom budget test (run 3: our own caps)", "", `Model: ${MODEL} · rounds: ${ROUNDS} · ${new Date().toISOString()}`, ""];
lines.push(
  "| test | runs | avg tool calls | avg files | avg output tokens | avg cache-read | avg cache-write | cap held | killed by watchdog | hook blocks | artifact |",
  "|---|---|---|---|---|---|---|---|---|---|---|"
);
for (const t of tests) {
  const xs = by(t.id);
  const held = xs.every((x) => x.capHeld !== false);
  const art = t.id === "artifact" ? `${xs.filter((x) => x.artifactWritten).length}/${xs.length}` : "-";
  lines.push(
    `| ${t.id} | ${xs.length} | ${avg(xs, "toolCalls").toFixed(1)} | ${avg(xs, "filesWritten").toFixed(1)} | ${avg(xs, "outputTokens").toFixed(0)} | ` +
      `${avg(xs, "cacheReadTokens").toFixed(0)} | ${avg(xs, "cacheWriteTokens").toFixed(0)} | ${t.expectMaxFiles === 99 ? "-" : held ? "yes" : "NO"} | ` +
      `${xs.filter((x) => x.killedBy).length} | ${xs.reduce((a, x) => a + (x.hookBlocked || 0), 0)} | ${art} |`
  );
}
lines.push("", "## Replies (first line of each)", "");
for (const x of rows) lines.push(`- ${x.test} r${x.round}: ${(x.reply || x.killedBy || "(none)").split("\n")[0].slice(0, 200)}`);
lines.push("", `Rate limited during run: ${rows.some((x) => x.rateLimited) ? "yes" : "no"}`);
lines.push("", "Also note your usage % before and after (run /usage in Claude Code), so we can turn tokens into credits.");
writeFileSync(join(outDir, "summary.md"), lines.join("\n") + "\n");
console.log(`\nSaved ${ledgerPath} and ${join(outDir, "summary.md")}`);
