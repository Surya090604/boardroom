import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, chmodSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "..", "skills", "boardroom", "scripts", "boardroom.mjs");
const GUARD = resolve(here, "..", "skills", "boardroom", "scripts", "guard.mjs");
const FAKE = resolve(here, "fixtures", "fake-claude.mjs");
chmodSync(FAKE, 0o755);

function br(cwd, args, env = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ANTHROPIC_API_KEY: "", BOARDROOM_CLAUDE_BIN: FAKE, ...env },
  });
  return { ...r, out: r.stdout + r.stderr };
}
const status = (cwd) => JSON.parse(br(cwd, ["status"]).stdout);

function company(budget = 300) {
  const cwd = mkdtempSync(join(tmpdir(), "br-test-"));
  assert.equal(br(cwd, ["init", "--goal", "Launch a booking app for dentists", "--name", "Molar", "--budget", String(budget)]).status, 0);
  return cwd;
}

test("init, hire, task and status", () => {
  const cwd = company();
  assert.ok(existsSync(join(cwd, "company", "charter.md")));
  assert.equal(br(cwd, ["hire", "--name", "Marketing", "--mission", "Get users", "--skills", "launch-strategy,copywriting", "--credits", "60"]).status, 0);
  assert.equal(br(cwd, ["task", "--dept", "marketing", "--title", "Launch plan", "--acceptance", "launch-plan.md exists"]).status, 0);
  const s = status(cwd);
  assert.equal(s.credits.reserve, 240);
  assert.deepEqual(s.departments[0].skills, ["launch-strategy", "copywriting"]);
  assert.equal(s.departments[0].tasks.length, 1);
});

test("max 3 active departments and no overspending the reserve", () => {
  const cwd = company(100);
  for (const n of ["A", "B", "C"]) assert.equal(br(cwd, ["hire", "--name", n, "--credits", "10"]).status, 0);
  const r = br(cwd, ["hire", "--name", "D", "--credits", "10"]);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /at most 3/);
  assert.notEqual(br(cwd, ["fund", "--dept", "a", "--credits", "500"]).status, 0);
});

test("a good cycle verifies the file, spends credits and writes standup, report and HQ", () => {
  const cwd = company();
  br(cwd, ["hire", "--name", "Marketing", "--credits", "60"]);
  br(cwd, ["task", "--dept", "marketing", "--title", "Launch plan"]);
  const r = br(cwd, ["cycle"], { FAKE_MODE: "good" });
  assert.equal(r.status, 0, r.out);
  const s = status(cwd);
  const d = s.departments[0];
  assert.match(d.tasks[0], /\[done\]/);
  assert.equal(d.credits.spent, 12.3);
  assert.equal(d.tasks.length, 2, "accepted the proposed follow-up task");
  assert.equal(d.needs_board, "approve the pricing");
  assert.ok(existsSync(join(cwd, "company", "standups", "cycle-1.md")));
  assert.equal(br(cwd, ["report"]).status, 0);
  const report = readFileSync(join(cwd, "company", "board", "report-cycle-1.md"), "utf8");
  assert.match(report, /Shipped and verified:\*\* 1 of 2/);
  assert.match(report, /approve the pricing/);
  const hq = readFileSync(join(cwd, "company", "hq.html"), "utf8");
  assert.match(hq, /Molar HQ/);
});

test("the auditor flags a claimed file that doesn't exist", () => {
  const cwd = company();
  br(cwd, ["hire", "--name", "Sales", "--credits", "60"]);
  br(cwd, ["task", "--dept", "sales", "--title", "Prospect list"]);
  br(cwd, ["cycle"], { FAKE_MODE: "liar" });
  const s = status(cwd);
  assert.match(s.departments[0].tasks[0], /\[todo\]/);
  const su = readFileSync(join(cwd, "company", "standups", "cycle-1.md"), "utf8");
  assert.match(su, /Claimed but not verified/);
  br(cwd, ["report"]);
  const report = readFileSync(join(cwd, "company", "board", "report-cycle-1.md"), "utf8");
  assert.match(report, /missing\.md \(missing\)/);
});

test("the watchdog kills a runaway department", () => {
  const cwd = company();
  br(cwd, ["hire", "--name", "Eng", "--credits", "60", "--max-tool-calls", "5"]);
  br(cwd, ["task", "--dept", "eng", "--title", "Build"]);
  const t0 = Date.now();
  const r = br(cwd, ["cycle"], { FAKE_MODE: "runaway" });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /stopped by watchdog: 6 tool calls \(allowance 5\)/);
  assert.ok(Date.now() - t0 < 10000);
  const led = readFileSync(join(cwd, "company", "ledger.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const run = led.find((e) => e.kind === "run");
  assert.ok(run.creditsEstimated);
  assert.ok(run.credits > 0);
});

test("the first budget block ends the run, and killed runs still count their usage", () => {
  const cwd = company();
  const cfg = mkdtempSync(join(tmpdir(), "br-cfg-"));
  br(cwd, ["hire", "--name", "Ops", "--credits", "60", "--max-tool-calls", "2"]);
  br(cwd, ["task", "--dept", "ops", "--title", "Notes"]);
  const t0 = Date.now();
  const r = br(cwd, ["cycle"], { FAKE_MODE: "hookblock", CLAUDE_CONFIG_DIR: cfg });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /stopped by budget: tool-call allowance of 2 used up/);
  assert.ok(Date.now() - t0 < 5000, "killed promptly, not left retrying");
  const run = readFileSync(join(cwd, "company", "ledger.jsonl"), "utf8").trim().split("\n").map(JSON.parse).find((e) => e.kind === "run");
  assert.equal(run.estimatedFrom, "transcript");
  assert.equal(run.tokens.cacheWrite, 38000);
  assert.equal(run.credits, 15.6, "38k cache-write + 25k cache-read + 400 out at Sonnet list price");
  const su = readFileSync(join(cwd, "company", "standups", "cycle-1.md"), "utf8");
  assert.match(su, /Written but not reported:.*note-1\.md.*note-2\.md/);
  assert.notEqual(br(cwd, ["accept", "--dept", "ops", "--task", "t1", "--files", "company/artifacts/ops/nope.md"]).status, 0);
  assert.equal(br(cwd, ["accept", "--dept", "ops", "--task", "t1", "--files", "company/artifacts/ops/note-1.md"]).status, 0);
  assert.match(status(cwd).departments[0].tasks[0], /\[done\]/);
});

test("a department's run stops when its credits are spent", () => {
  const cwd = company();
  br(cwd, ["hire", "--name", "Eng", "--credits", "20"]);
  br(cwd, ["task", "--dept", "eng", "--title", "Build"]);
  const r = br(cwd, ["cycle"], { FAKE_MODE: "spender" });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /stopped by budget: [\d.]+ of 20 credits used/);
  const d = status(cwd).departments[0];
  // Usage that arrives while the kill lands still counts (it was really used), so allow two messages over.
  assert.ok(d.credits.spent >= 20 && d.credits.spent <= 23, `spent ${d.credits.spent}: overshoot is at most a couple of messages`);
  assert.equal(d.status, "out-of-credits");
});

test("departments under the minimum to start aren't run", () => {
  const cwd = company();
  br(cwd, ["hire", "--name", "A", "--credits", "10"]);
  br(cwd, ["cycle"], { FAKE_MODE: "spender" });
  assert.match(readFileSync(join(cwd, "company", "standups", "cycle-1.md"), "utf8"), /out of credits/);
  assert.equal(status(cwd).departments[0].credits.spent, 0);
});

test("hitting the plan's usage limit pauses the company", () => {
  const cwd = company();
  br(cwd, ["hire", "--name", "A", "--credits", "60"]);
  br(cwd, ["hire", "--name", "B", "--credits", "60"]);
  const r = br(cwd, ["cycle"], { FAKE_MODE: "ratelimit" });
  assert.match(r.out, /usage limit was hit/);
  assert.doesNotMatch(r.out, /B working/, "stops before the next department");
  assert.ok(status(cwd).paused);
  assert.match(br(cwd, ["cycle"]).out, /Paused until/);
});

test("funding rounds and cuts move credits through the reserve", () => {
  const cwd = company(200);
  br(cwd, ["hire", "--name", "A", "--credits", "40"]);
  br(cwd, ["fund", "--dept", "a", "--credits", "30", "--kind", "series-a"]);
  let s = status(cwd);
  assert.equal(s.departments[0].credits.left, 70);
  assert.equal(s.credits.reserve, 130);
  br(cwd, ["cut", "--dept", "a", "--reason", "nothing shipped"]);
  s = status(cwd);
  assert.equal(s.departments[0].status, "cut");
  assert.equal(s.credits.reserve, 200);
});

test("out-of-credits departments are skipped", () => {
  const cwd = company();
  br(cwd, ["hire", "--name", "A", "--credits", "3"]);
  const r = br(cwd, ["cycle"], { FAKE_MODE: "good" });
  assert.match(readFileSync(join(cwd, "company", "standups", "cycle-1.md"), "utf8"), /out of credits/);
  assert.equal(r.status, 0);
});

function guard(input, env) {
  const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify(input), encoding: "utf8", env: { ...process.env, ...env } });
  return r.stdout ? JSON.parse(r.stdout) : null;
}

test("guard: counts tool calls, then blocks and stops the session", () => {
  const dir = mkdtempSync(join(tmpdir(), "br-guard-"));
  const env = { BOARDROOM_CAP_FILE: join(dir, "cap.json"), BOARDROOM_MAX_TOOL_CALLS: "2", BOARDROOM_WRITE_ROOT: dir };
  assert.equal(guard({ tool_name: "Read" }, env), null);
  assert.equal(guard({ tool_name: "Read" }, env), null);
  const third = guard({ tool_name: "Read" }, env);
  assert.equal(third.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(third.continue, false);
});

test("guard: departments can't use a shell, but the run goes on", () => {
  const dir = mkdtempSync(join(tmpdir(), "br-guard-"));
  const env = { BOARDROOM_CAP_FILE: join(dir, "cap.json"), BOARDROOM_MAX_TOOL_CALLS: "10", BOARDROOM_WRITE_ROOT: dir };
  for (const tool_name of ["Bash", "PowerShell"]) {
    const out = guard({ tool_name, tool_input: { command: "ls" } }, env);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.notEqual(out.continue, false);
  }
  const cap = JSON.parse(readFileSync(join(dir, "cap.json"), "utf8"));
  assert.equal(cap.shell, 2);
  assert.equal(cap.blocked, 0, "a shell attempt isn't a budget block, so the runner doesn't kill the run");
});

test("guard: keeps writes inside the department's folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "br-guard-"));
  const env = { BOARDROOM_CAP_FILE: join(dir, "cap.json"), BOARDROOM_MAX_TOOL_CALLS: "10", BOARDROOM_WRITE_ROOT: join(dir, "artifacts", "mkt") };
  assert.equal(guard({ tool_name: "Write", tool_input: { file_path: join(dir, "artifacts", "mkt", "a.md") } }, env), null);
  const out = guard({ tool_name: "Write", tool_input: { file_path: join(dir, "src", "app.js") } }, env);
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.notEqual(out.continue, false, "a wrong path is refused but doesn't end the run");
  const trick = guard({ tool_name: "Edit", tool_input: { file_path: join(dir, "artifacts", "mkt", "..", "..", "x.md") } }, env);
  assert.equal(trick.hookSpecificOutput.permissionDecision, "deny");
});

test("guard: does nothing outside a Boardroom run", () => {
  const r = spawnSync(process.execPath, [GUARD], { input: "{}", encoding: "utf8", env: { ...process.env, BOARDROOM_CAP_FILE: "" } });
  assert.equal(r.stdout, "");
  assert.equal(r.status, 0);
});
