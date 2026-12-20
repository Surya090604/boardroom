// Runs one department as its own headless Claude Code process, on the user's
// Claude plan login, with caps that actually hold:
//   1. guard.mjs (PreToolUse hook) runs before every tool call, so it is the
//      real gate: past the allowance it denies the call, and keeps writes in
//      the department's folder.
//   2. The first time the guard denies a call, this runner kills the process.
//      (In testing, the hook's `continue: false` did not end a -p session.)
//   3. A watchdog here reads the live event stream and kills the process if
//      tool calls, output tokens or time go past the limit. It's a backstop
//      only, for when the hook never fires: it sees calls as they're
//      announced, and Claude can announce several in one batch that start
//      before the kill lands, so on its own it can overshoot by a batch.
//      In the Pro test the hook held every time.
//   4. Credits: the same watchdog prices the streamed usage live and stops
//      the run once the department's balance is spent. It can overshoot by
//      the one message that crossed the line, never by a whole run.
// `--max-turns` is not used: in testing it did not stop runs.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { join, resolve, dirname, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeUsage, totals, costUsd, bestTotals } from "./usage.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const guardPath = resolve(here, "..", "guard.mjs");
const isWin = process.platform === "win32";

// On Windows, claude is a .cmd shim, so it must run through the shell, and the
// shell splits arguments at spaces. Quote anything with a space; send the
// prompt itself on stdin.
const q = (s) => (isWin && /[\s&()^|<>]/.test(s) ? `"${s}"` : s);

const TOOLS = "Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,Skill";
// Departments never get a shell, even if the user's own settings allow one.
const NO_TOOLS = "Bash,PowerShell,BashOutput,KillShell";
// A run's first message alone writes the whole prompt to cache (about 14
// credits on Sonnet), so a department needs at least this much to start.
export const MIN_CREDITS_TO_START = 15;

export function buildPrompt(company, d, p) {
  const open = d.tasks.filter((t) => t.status !== "done");
  const done = d.tasks.filter((t) => t.status === "done");
  const charter = existsSync(p.charter) ? readFileSync(p.charter, "utf8").slice(0, 6000) : "";
  const outDir = relative(p.root, join(p.artifacts, d.id)).split("\\").join("/");
  const skills = d.skills.length
    ? `Skills hired for this department (use them when they fit, through the Skill tool): ${d.skills.join(", ")}. If one isn't installed, do the work yourself.`
    : "No specific skills were hired. Do the work yourself.";
  return `You are the ${d.name} department of "${company.name}", a company run by an AI CEO.
Company goal: ${company.goal}
Your mission: ${d.mission || "(see the charter)"}

## Company charter
${charter}

## Your open tasks
${open.map((t) => `- [${t.id}] ${t.title}${t.acceptance ? `\n  Done when: ${t.acceptance}` : ""}`).join("\n") || "- (none: propose the next most useful task in your status block)"}

## Already done
${done.map((t) => `- [${t.id}] ${t.title}: ${t.artifacts.join(", ")}`).join("\n") || "- (nothing yet)"}

## Rules
- ${skills}
- Every task you finish must produce a real file (doc, page, sheet, code or draft) saved inside ${d.writeAnywhere ? "this project" : `${outDir}/`}. No file means the task isn't done.
- You have a budget of ${d.maxToolCalls} tool calls and about ${Math.floor(d.credits.granted - d.credits.spent)} credits this run, both counted by the system; when either runs out, the run ends at once and you lose the chance to report. So plan to finish within the budget, save files as you go, and write your status block in your final reply. Work on the most important task first.
- You can't send email, post, deploy or spend money. If a task needs that, write a draft and list it under "needs_board".
- Be honest. Only list a task as done if its file exists.

## Finish with your status block
End your final reply with exactly one fenced block like this:
\`\`\`boardroom-status
{"done":[{"task":"t1","artifacts":["${outDir}/example.md"],"summary":"one line"}],
 "next":"what you'd do next, one line",
 "blocked":"anything blocking you, or empty",
 "needs_board":"decisions or approvals you need from the board, or empty",
 "new_tasks":[{"title":"...","acceptance":"..."}]}
\`\`\`
`;
}

export function parseStatus(text) {
  if (typeof text !== "string") return null;
  const m = text.match(/```boardroom-status\s*([\s\S]*?)```/);
  if (!m) return null;
  try {
    const s = JSON.parse(m[1]);
    return {
      done: Array.isArray(s.done) ? s.done : [],
      next: String(s.next || ""),
      blocked: String(s.blocked || ""),
      needs_board: String(s.needs_board || ""),
      new_tasks: Array.isArray(s.new_tasks) ? s.new_tasks.slice(0, 5) : [],
    };
  } catch {
    return null;
  }
}

function killTree(child) {
  if (isWin) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* gone */
      }
    }
  }
}

export function runDepartment(company, d, p, opts = {}) {
  const maxToolCalls = d.maxToolCalls;
  // Credit cap: the department's balance when the run starts. The watchdog
  // prices the streamed usage live and stops the run once it's spent.
  const creditLimit = opts.creditLimit ?? Math.max(0, d.credits.granted - d.credits.spent);
  const hardOutputTokens = opts.hardOutputTokens ?? 20000;
  const timeoutMs = opts.timeoutMs ?? 15 * 60 * 1000;
  const outDir = join(p.artifacts, d.id);
  mkdirSync(outDir, { recursive: true });
  mkdirSync(p.runtime, { recursive: true });
  const capFile = join(p.runtime, `cap-${d.id}-${Date.now()}.json`);
  const settingsFile = join(p.runtime, `settings-${d.id}.json`);
  writeFileSync(
    settingsFile,
    JSON.stringify(
      { hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `node "${guardPath}"` }] }] } },
      null,
      2
    )
  );
  const prompt = buildPrompt(company, d, p);
  const started = Date.now();

  // A .mjs/.js stand-in (tests) runs through node directly; Windows can't execute it via the shell.
  const bin = opts.claudeBin || "claude";
  const viaNode = /\.(m?js|cjs)$/i.test(bin);

  return new Promise((done) => {
    const child = spawn(
      viaNode ? process.execPath : bin,
      [
        ...(viaNode ? [bin] : []),
        "-p",
        "--output-format", "stream-json",
        "--verbose",
        "--model", company.model || "sonnet",
        "--permission-mode", "acceptEdits",
        "--allowedTools", TOOLS,
        "--disallowedTools", NO_TOOLS,
        "--settings", viaNode ? settingsFile : q(settingsFile),
      ],
      {
        cwd: p.root,
        shell: isWin && !viaNode,
        detached: !isWin,
        env: {
          ...process.env,
          BOARDROOM_CAP_FILE: capFile,
          BOARDROOM_MAX_TOOL_CALLS: String(maxToolCalls),
          BOARDROOM_WRITE_ROOT: d.writeAnywhere ? p.root : outDir,
        },
      }
    );
    child.stdin.end(prompt);

    let buf = "";
    let stderr = "";
    let result = null;
    let lastText = "";
    let toolCalls = 0;
    let sessionId = null;
    const usageById = new Map();
    let killedBy = null;
    let spawnError = null;
    const stop = (why) => {
      if (killedBy) return;
      killedBy = why;
      killTree(child);
    };

    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.session_id && !sessionId) sessionId = ev.session_id;
        if (ev.type === "assistant" && ev.message) {
          const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
          toolCalls += blocks.filter((b) => b.type === "tool_use").length;
          const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
          if (text) lastText = text;
          mergeUsage(usageById, ev.message.id, ev.message.usage);
          const liveCredits = costUsd(totals(usageById), company.model) * 100;
          if (toolCalls > maxToolCalls) stop(`watchdog: ${toolCalls} tool calls (allowance ${maxToolCalls})`);
          else if (liveCredits >= creditLimit) stop(`budget: ${Math.round(liveCredits * 10) / 10} of ${Math.round(creditLimit * 10) / 10} credits used`);
          else if (totals(usageById).output > hardOutputTokens) stop(`watchdog: over ${hardOutputTokens} output tokens`);
        } else if (ev.type === "result") {
          result = ev;
        }
      }
    });
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    child.on("error", (e) => {
      spawnError = String(e.message);
    });
    // End the run as soon as the guard has denied a call for budget reasons.
    const poll = setInterval(() => {
      try {
        if (existsSync(capFile) && JSON.parse(readFileSync(capFile, "utf8")).blocked > 0) stop(`budget: tool-call allowance of ${maxToolCalls} used up`);
      } catch {
        /* file mid-write; check again next tick */
      }
    }, 150);
    const timer = setTimeout(() => stop(`timeout: ${Math.round(timeoutMs / 60000)} minutes`), timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      clearInterval(poll);
      const mu = result?.modelUsage ? Object.values(result.modelUsage) : [];
      const sum = (k) => mu.reduce((a, m) => a + (m[k] || 0), 0);
      const guard = existsSync(capFile) ? JSON.parse(readFileSync(capFile, "utf8")) : null;
      const replyText = typeof result?.result === "string" ? result.result : lastText;
      const reported = Number(result?.total_cost_usd);
      let tokens;
      let usd;
      let estimatedFrom = null;
      if (Number.isFinite(reported)) {
        usd = reported;
        tokens = { input: sum("inputTokens"), output: sum("outputTokens"), cacheRead: sum("cacheReadInputTokens"), cacheWrite: sum("cacheCreationInputTokens") };
      } else {
        // Killed or crashed: no result event. Rebuild usage from the stream and the session transcript.
        const t = bestTotals(usageById, sessionId, opts.projectsDir);
        estimatedFrom = t.source;
        tokens = { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite };
        usd = costUsd(tokens, company.model);
      }
      const credits = Math.round(usd * 1000) / 10;
      const rateLimited = /rate.?limit|usage limit|limit reached|resets? at/i.test(stderr + (replyText || ""));
      done({
        dept: d.id,
        sessionId,
        startedAt: new Date(started).toISOString(),
        wallMs: Date.now() - started,
        exitCode: code,
        subtype: result?.subtype ?? null,
        isError: result?.is_error ?? null,
        toolCalls,
        guardCalls: guard?.calls ?? null,
        guardBlocked: guard?.blocked ?? 0,
        guardOutside: guard?.outside ?? 0,
        killedBy,
        credits,
        creditsEstimated: estimatedFrom !== null,
        estimatedFrom,
        tokens,
        status: parseStatus(replyText),
        reply: (replyText || "").slice(-2000),
        rateLimited,
        error: spawnError,
        stderrTail: stderr.slice(-400),
      });
    });
  });
}

// Files the department wrote during this run, whether or not it reported
// them. A run that's stopped for budget never gets to write its status
// block, so the standup still shows what it made.
export function filesWritten(dir, sinceIso, root) {
  const since = new Date(sinceIso).getTime() - 2000;
  const out = [];
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (statSync(f).mtimeMs >= since) out.push(relative(root, f).split("\\").join("/"));
    }
  };
  walk(dir);
  return out;
}

// The auditor's first pass is free and deterministic: does each claimed file
// exist, is it inside the company folder (or project), and was it written
// during this run?
export function audit(claims, p, startedAtIso, d) {
  const since = new Date(startedAtIso).getTime() - 2000;
  return (claims || []).map((c) => {
    const files = Array.isArray(c.artifacts) ? c.artifacts : [];
    const checks = files.map((f) => {
      const abs = isAbsolute(f) ? f : resolve(p.root, f);
      const rel = relative(p.root, abs);
      const inside = !rel.startsWith("..") && !isAbsolute(rel);
      const ok = inside && existsSync(abs);
      const st = ok ? statSync(abs) : null;
      return {
        file: rel.split("\\").join("/"),
        exists: ok,
        fresh: ok ? st.mtimeMs >= since : false,
        bytes: ok ? st.size : 0,
      };
    });
    const verified = checks.length > 0 && checks.every((x) => x.exists && x.fresh && x.bytes > 0);
    return { task: String(c.task || ""), summary: String(c.summary || ""), checks, verified };
  });
}
