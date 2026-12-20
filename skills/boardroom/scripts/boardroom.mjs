#!/usr/bin/env node
// Boardroom: run an AI company on your Claude plan.
//
//   boardroom init --goal "launch a booking app for dentists" [--name "Molar"] [--budget 300]
//   boardroom roster                         list free skills the CEO can hire
//   boardroom hire --name Marketing --mission "..." --skills a,b --credits 60 [--max-tool-calls 25] [--write-anywhere]
//   boardroom task --dept marketing --title "..." [--acceptance "..."]
//   boardroom cycle [--dept marketing]       run one work cycle (departments run one at a time)
//   boardroom fund --dept marketing --credits 40 [--kind seed|series-a|bridge|round]
//   boardroom cut --dept sales [--reason "..."]
//   boardroom accept --dept marketing --task t1 --files company/artifacts/marketing/plan.md
//   boardroom report [--note path/to/ceo-note.md]
//   boardroom status
//
// State lives in ./company/. Nothing here costs money: departments run on
// your Claude plan login, and credits only measure usage.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as C from "./lib/company.mjs";
import { runDepartment, audit, filesWritten, MIN_CREDITS_TO_START } from "./lib/runner.mjs";
import { standup, boardReport, writeHq } from "./lib/report.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const [cmd, ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith("--")) {
    const k = rest[i].slice(2);
    const v = rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[++i] : true;
    flags[k] = v;
  }
}
const need = (k) => {
  if (flags[k] === undefined || flags[k] === true) throw new Error(`Missing --${k}`);
  return String(flags[k]);
};
const p = C.paths(flags.root ? String(flags.root) : process.cwd());
const MIN_CREDITS_TO_RUN = MIN_CREDITS_TO_START;

async function main() {
  switch (cmd) {
    case "init": {
      if (process.env.ANTHROPIC_API_KEY) console.warn("Note: ANTHROPIC_API_KEY is set. Unset it so departments run on your Claude plan, not the API.");
      const c = C.init({ goal: need("goal"), name: flags.name, budget: flags.budget ?? 300, model: flags.model ?? "sonnet" }, p);
      writeHq(c, p);
      console.log(`Founded "${c.name}" with ${c.credits.total} credits in reserve.\nNext: write company/charter.md, then hire departments.`);
      break;
    }
    case "roster": {
      const roster = JSON.parse(readFileSync(resolve(here, "..", "roster.json"), "utf8"));
      for (const d of roster.departments) {
        console.log(`\n${d.name}: ${d.what}`);
        for (const s of d.skills) console.log(`  - ${s.skill}  (${s.source}, ${s.license})  ${s.use}`);
      }
      console.log("\nInstall commands:");
      for (const s of roster.sources) console.log(`  ${s.id}: ${s.install}`);
      break;
    }
    case "hire": {
      const c = C.load(p);
      const d = C.addDept(c, {
        id: flags.id,
        name: need("name"),
        mission: flags.mission ? String(flags.mission) : "",
        skills: flags.skills ? String(flags.skills).split(",").map((s) => s.trim()).filter(Boolean) : [],
        credits: flags.credits ?? 0,
        maxToolCalls: flags["max-tool-calls"] ?? 25,
        writeAnywhere: Boolean(flags["write-anywhere"]),
      });
      C.save(c, p);
      C.ledger({ kind: "hire", dept: d.id, credits: d.credits.granted, skills: d.skills }, p);
      writeHq(c, p);
      console.log(`Hired ${d.name} (${d.id}) with ${d.credits.granted} seed credits. Reserve: ${c.credits.reserve}.`);
      break;
    }
    case "task": {
      const c = C.load(p);
      const t = C.addTask(c, need("dept"), { title: need("title"), acceptance: flags.acceptance ? String(flags.acceptance) : "" });
      C.save(c, p);
      console.log(`Added ${t.id} to ${flags.dept}: ${t.title}`);
      break;
    }
    case "fund": {
      const c = C.load(p);
      const d = C.fund(c, need("dept"), need("credits"), flags.kind ? String(flags.kind) : "round");
      C.save(c, p);
      C.ledger({ kind: "fund", dept: d.id, credits: Number(flags.credits), round: flags.kind || "round", cycle: c.cycle }, p);
      writeHq(c, p);
      console.log(`${d.name} raised ${flags.credits} credits. Balance ${C.balance(d)}. Reserve ${c.credits.reserve}.`);
      break;
    }
    case "cut": {
      const c = C.load(p);
      const { dept: d, returned } = C.cut(c, need("dept"), flags.reason ? String(flags.reason) : "");
      C.save(c, p);
      C.ledger({ kind: "cut", dept: d.id, returned, reason: flags.reason || "", cycle: c.cycle }, p);
      writeHq(c, p);
      console.log(`Cut ${d.name}. ${returned} credits went back to reserve (now ${c.credits.reserve}).`);
      break;
    }
    case "cycle":
      return cycle();
    case "accept": {
      // The CEO accepts work a department made but didn't report (e.g. it was
      // stopped for budget before writing its status block). Files must exist.
      const c = C.load(p);
      const d = C.dept(c, need("dept"));
      const t = d.tasks.find((x) => x.id === need("task"));
      if (!t) throw new Error(`No task ${flags.task} in ${d.id}.`);
      const files = need("files").split(",").map((f) => f.trim()).filter(Boolean);
      const missing = files.filter((f) => !existsSync(resolve(p.root, f)));
      if (missing.length) throw new Error(`Not accepted, these files don't exist: ${missing.join(", ")}`);
      Object.assign(t, { status: "done", artifacts: files, verified: true, cycleDone: c.cycle, acceptedBy: "ceo" });
      C.save(c, p);
      C.ledger({ kind: "accept", dept: d.id, task: t.id, files, cycle: c.cycle }, p);
      writeHq(c, p);
      console.log(`Accepted ${t.id} for ${d.name}: ${files.join(", ")}`);
      break;
    }
    case "report": {
      const c = C.load(p);
      const note = flags.note && existsSync(String(flags.note)) ? readFileSync(String(flags.note), "utf8") : "";
      const out = join(p.board, `report-cycle-${c.cycle}.md`);
      writeFileSync(out, boardReport(c, p, note));
      writeHq(c, p);
      console.log(`Board report: ${out}\nHQ: ${p.hq}`);
      break;
    }
    case "status": {
      const c = C.load(p);
      console.log(
        JSON.stringify(
          {
            name: c.name,
            goal: c.goal,
            cycle: c.cycle,
            paused: c.paused,
            credits: { total: c.credits.total, reserve: c.credits.reserve },
            departments: c.departments.map((d) => ({
              id: d.id,
              name: d.name,
              status: d.status,
              skills: d.skills,
              credits: { granted: d.credits.granted, spent: Math.round(d.credits.spent * 10) / 10, left: C.balance(d) },
              tasks: d.tasks.map((t) => `${t.id} [${t.status}] ${t.title}`),
              next: d.lastStatus?.next || null,
              blocked: d.lastStatus?.blocked || null,
              needs_board: d.lastStatus?.needs_board || null,
            })),
          },
          null,
          2
        )
      );
      break;
    }
    default:
      console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 16).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  }
}

async function cycle() {
  const c = C.load(p);
  if (c.paused?.until && new Date(c.paused.until) > new Date()) {
    console.log(`Paused until ${c.paused.until}: ${c.paused.reason}. Run cycle again after that.`);
    return;
  }
  c.paused = null;
  const targets = c.departments.filter((d) => d.status !== "cut" && (!flags.dept || d.id === flags.dept));
  if (!targets.length) throw new Error("No departments to run. Hire one first.");
  c.cycle += 1;
  C.save(c, p);
  const results = [];
  for (const d of targets) {
    if (C.balance(d) < MIN_CREDITS_TO_RUN) {
      d.status = "out-of-credits";
      results.push({ dept: d.id, skipped: `out of credits (${C.balance(d)} left)` });
      continue;
    }
    process.stdout.write(`Cycle ${c.cycle} · ${d.name} working... `);
    const r = await runDepartment(c, d, p, { claudeBin: process.env.BOARDROOM_CLAUDE_BIN });
    if (r.error) {
      console.log(`could not start claude: ${r.error}`);
      results.push({ dept: d.id, skipped: `could not start claude: ${r.error}` });
      break;
    }
    d.credits.spent += r.credits;
    r.audit = audit(r.status?.done, p, r.startedAt, d);
    const claimed = new Set(r.audit.flatMap((a) => a.checks.map((x) => x.file)));
    r.unreported = filesWritten(join(p.artifacts, d.id), r.startedAt, p.root).filter((f) => !claimed.has(f));
    for (const a of r.audit) {
      const t = d.tasks.find((x) => x.id === a.task);
      if (t && a.verified) {
        t.status = "done";
        t.artifacts = a.checks.map((x) => x.file);
        t.verified = true;
        t.cycleDone = c.cycle;
      }
    }
    for (const nt of r.status?.new_tasks || []) {
      if (nt?.title && d.tasks.filter((t) => t.status !== "done").length < 5) C.addTask(c, d.id, { title: String(nt.title), acceptance: String(nt.acceptance || "") });
    }
    if (r.status) d.lastStatus = { next: r.status.next, blocked: r.status.blocked, needs_board: r.status.needs_board, cycle: c.cycle };
    if (C.balance(d) <= 0) d.status = "out-of-credits";
    C.ledger({ kind: "run", cycle: c.cycle, ...r, reply: undefined, replyTail: r.reply.slice(-600) }, p);
    results.push(r);
    C.save(c, p);
    const v = r.audit.filter((a) => a.verified).length;
    console.log(`${r.credits} credits, ${r.toolCalls} tool calls, ${v} task(s) verified${r.killedBy ? `, stopped by ${r.killedBy}` : ""}${r.status ? "" : ", no status block"}`);
    if (r.rateLimited) {
      c.paused = { until: new Date(Date.now() + 60 * 60 * 1000).toISOString(), reason: "Claude plan usage limit reached" };
      C.save(c, p);
      console.log("Your Claude plan's usage limit was hit. The company is paused; run cycle again once it resets.");
      break;
    }
  }
  const su = standup(c, results);
  writeFileSync(join(p.standups, `cycle-${c.cycle}.md`), su);
  C.save(c, p);
  writeHq(c, p);
  console.log(`\nStandup: ${join(p.standups, `cycle-${c.cycle}.md`)}\nHQ: ${p.hq}`);
}

main().catch((e) => {
  console.error(`boardroom: ${e.message}`);
  process.exit(1);
});
