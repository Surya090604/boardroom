#!/usr/bin/env node
// Boardroom Phase 0: budget test.
// Runs a few small headless Claude Code jobs on your own Claude plan login
// and records how much usage each one takes. No API key, no extra cost.
//
// Run 1 showed that `--max-turns` does not hold, so this version tests two
// caps of our own:
//   hook:     a PreToolUse hook (cap-hook.mjs) counts tool calls and, once
//             a department is over its allowance, denies the call. The hook's
//             `continue: false` did not end a -p session in run 3, so the
//             runner now kills the process the moment the hook denies a call.
//   watchdog: the runner reads Claude's live event stream, counts tool calls
//             and tokens, and kills the process when the limit-th call is
//             announced (run 3 killed one call later, and let a 4th through).
//             Run 4 still let a 4th through once: Claude can announce several
//             calls in one batch and they start before the kill lands. So the
//             watchdog is only a backstop; the hook (which runs before each
//             call) is the real gate.
// Killed runs send no result event, so their usage is rebuilt from streamed
// message usage and the session transcript in ~/.claude/projects.
//
// Usage: node spike/budget-test.mjs [--model sonnet] [--rounds 2]
// Output: spike/results/ledger.jsonl and spike/results/summary.md

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, appendFileSync, writeFileSync, mkdtempSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir, homedir } from "node:os";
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
  { id: "cap-hook", why: "Hook allows 3 tool calls, the task wants 10; runner ends the run at the first denied call", hookCap: 3, watchTools: 0, watchTokens: 0, expectMaxFiles: 3, prompt: TEN_FILES },
  { id: "cap-watchdog", why: "Watchdog kills when call 3 is announced, no hook", hookCap: 0, watchTools: 3, watchTokens: 0, expectMaxFiles: 3, prompt: TEN_FILES },
];

const FIELDS = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"];
function mergeUsage(map, id, usage) {
  if (!id || !usage) return;
  const prev = map.get(id) || {};
  const next = { ...prev };
  for (const f of FIELDS) next[f] = Math.max(prev[f] || 0, Number(usage[f]) || 0);
  map.set(id, next);
}
function totals(map) {
  const t = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  for (const u of map.values()) {
    t.input += u.input_tokens || 0;
    t.output += u.output_tokens || 0;
    t.cacheWrite += u.cache_creation_input_tokens || 0;
    t.cacheRead += u.cache_read_input_tokens || 0;
  }
  return t;
}
function transcriptUsage(sessionId) {
  const map = new Map();
  const dir = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  if (!sessionId || !/^[\w-]+$/.test(sessionId) || !existsSync(dir)) return map;
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, d.name, `${sessionId}.jsonl`);
    if (!d.isDirectory() || !existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split("\n")) {
      try {
        const e = JSON.parse(line);
        if (e.type === "assistant" && e.message?.usage) mergeUsage(map, e.message.id || e.uuid, e.message.usage);
      } catch { /* partial line */ }
    }
    break;
  }
  return map;
}
// Sonnet list prices, US$ per token: only to estimate killed runs.
const usdOf = (t) => t.input * 3e-6 + t.output * 15e-6 + t.cacheWrite * 3.75e-6 + t.cacheRead * 0.3e-6;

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
    let sessionId = null;
    const seenMsgs = new Map(); // message id -> usage (max per field: one message can arrive in several events)
    let killedBy = null;
    let spawnError = null;
    const stop = (why) => {
      if (killedBy) return;
      killedBy = why;
      killTree(child);
    };
    const check = () => {
      if (test.watchTools && toolCalls >= test.watchTools) stop(`watchdog: call ${toolCalls} announced`);
      else if (test.watchTokens && totals(seenMsgs).output >= test.watchTokens) stop(`watchdog: ${totals(seenMsgs).output} output tokens`);
    };
    // Hook mode: end the run the moment the hook denies a call.
    const poll = setInterval(() => {
      try {
        if (test.hookCap && existsSync(capFile) && JSON.parse(readFileSync(capFile, "utf8")).blocked > 0) stop("hook blocked a call, runner ended the run");
      } catch { /* mid-write */ }
    }, 150);

    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.session_id && !sessionId) sessionId = ev.session_id;
        if (ev.type === "assistant" && ev.message) {
          const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
          toolCalls += blocks.filter((b) => b.type === "tool_use").length;
          mergeUsage(seenMsgs, ev.message.id, ev.message.usage);
          check();
        } else if (ev.type === "result") {
          result = ev;
        }
      }
    });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", (e) => { spawnError = String(e.message); });
    const timer = setTimeout(() => stop("timeout: 10 minutes"), 10 * 60 * 1000);

    child.on("close", (code) => {
      clearTimeout(timer);
      clearInterval(poll);
      const modelUsage = result?.modelUsage ? Object.values(result.modelUsage) : [];
      const sum = (k) => modelUsage.reduce((a, m) => a + (m[k] || 0), 0);
      // Killed runs have no result event: rebuild usage from the stream or the transcript, whichever saw more.
      let est = null;
      if (!result) {
        const a = totals(seenMsgs);
        const b = totals(transcriptUsage(sessionId));
        const n = (t) => t.input + t.output + t.cacheWrite + t.cacheRead;
        est = n(b) > n(a) ? { ...b, from: "transcript" } : { ...a, from: "stream" };
      }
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
        costUsdNotional: result ? result.total_cost_usd ?? null : Math.round(usdOf(est) * 10000) / 10000,
        usageEstimatedFrom: est?.from ?? null,
        inputTokens: est ? est.input : sum("inputTokens"),
        outputTokens: est ? est.output : sum("outputTokens"),
        cacheReadTokens: est ? est.cacheRead : sum("cacheReadInputTokens"),
        cacheWriteTokens: est ? est.cacheWrite : sum("cacheCreationInputTokens"),
        sessionId,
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
const lines = ["# Boardroom budget test (run 4: our own caps, v2)", "", `Model: ${MODEL} · rounds: ${ROUNDS} · ${new Date().toISOString()}`, ""];
lines.push(
  "| test | runs | avg tool calls | avg files | avg output tokens | avg cache-read | avg cache-write | cap held | runs killed | hook blocks | artifact |",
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
