// Standups, board reports and the HQ dashboard. All built from the company
// files and the ledger, with no model calls, so they cost nothing.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { balance, readLedger } from "./company.mjs";

const pct = (a, b) => (b > 0 ? Math.round((a / b) * 100) : 0);
const fmt = (n) => (Math.round(Number(n) * 10) / 10).toString();

export function standup(company, results) {
  const lines = [`# Standup, cycle ${company.cycle}`, "", `_${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC_`, ""];
  for (const r of results) {
    const d = company.departments.find((x) => x.id === r.dept);
    const s = r.status;
    lines.push(`## ${d?.name || r.dept}`);
    if (r.skipped) {
      lines.push(`- Skipped: ${r.skipped}`, "");
      continue;
    }
    const verified = (r.audit || []).filter((a) => a.verified);
    const failed = (r.audit || []).filter((a) => !a.verified);
    lines.push(`- **Done:** ${verified.map((a) => `${a.task} (${a.checks.map((c) => c.file).join(", ")})`).join("; ") || "nothing verified"}`);
    if (failed.length) lines.push(`- **Claimed but not verified:** ${failed.map((a) => a.task).join(", ")}`);
    if (r.unreported?.length) lines.push(`- **Written but not reported:** ${r.unreported.join(", ")} (check them, then \`accept\` the task if they're good)`);
    lines.push(`- **Next:** ${s?.next || "(no status block)"}`);
    if (s?.blocked) lines.push(`- **Blocked:** ${s.blocked}`);
    if (s?.needs_board) lines.push(`- **Needs the board:** ${s.needs_board}`);
    lines.push(`- **Spent:** ${fmt(r.credits)} credits${r.creditsEstimated ? " (estimated)" : ""}, ${r.toolCalls} tool calls${r.killedBy ? `, stopped by ${r.killedBy}` : ""}${r.guardBlocked ? ", hit its tool-call budget" : ""}`);
    if (d) lines.push(`- **Left:** ${fmt(balance(d))} of ${fmt(d.credits.granted)} credits`);
    lines.push("");
  }
  return lines.join("\n");
}

export function boardReport(company, p, ceoNote = "") {
  const led = readLedger(p).filter((e) => e.kind === "run");
  const spent = company.departments.reduce((a, d) => a + d.credits.spent, 0);
  const allTasks = company.departments.flatMap((d) => d.tasks.map((t) => ({ ...t, dept: d.name })));
  const doneTasks = allTasks.filter((t) => t.status === "done");
  const unverified = led.flatMap((e) => (e.audit || []).filter((a) => !a.verified).map((a) => ({ ...a, dept: e.dept, cycle: e.cycle })));
  const asks = company.departments.filter((d) => d.lastStatus?.needs_board).map((d) => `- **${d.name}:** ${d.lastStatus.needs_board}`);
  const blocked = company.departments.filter((d) => d.lastStatus?.blocked).map((d) => `- **${d.name}:** ${d.lastStatus.blocked}`);
  const broke = company.departments.filter((d) => d.status === "active" && balance(d) <= 0).map((d) => `- **${d.name}** is out of credits. Fund it or cut it.`);

  const L = [];
  L.push(`# Board report: ${company.name}`, "", `Cycle ${company.cycle} · ${new Date().toISOString().slice(0, 10)}`, "");
  L.push(`**Goal:** ${company.goal}`, "");
  if (ceoNote.trim()) L.push("## Letter from the CEO", "", ceoNote.trim(), "");
  L.push("## At a glance", "");
  L.push(`- **Shipped and verified:** ${doneTasks.length} of ${allTasks.length} tasks`);
  L.push(`- **Credits spent:** ${fmt(spent)} of ${company.credits.total} (${pct(spent, company.credits.total)}%), ${fmt(company.credits.reserve)} in reserve`);
  L.push(`- **Cost per shipped task:** ${doneTasks.length ? fmt(spent / doneTasks.length) + " credits" : "n/a"}`);
  L.push(`- **Department runs:** ${led.length}`, "");
  L.push("## Departments", "", "| Department | Status | Granted | Spent | Left | Tasks done | Rounds |", "|---|---|---|---|---|---|---|");
  for (const d of company.departments) {
    const dd = d.tasks.filter((t) => t.status === "done").length;
    L.push(`| ${d.name} | ${d.status} | ${fmt(d.credits.granted)} | ${fmt(d.credits.spent)} | ${fmt(balance(d))} | ${dd}/${d.tasks.length} | ${d.rounds.map((r) => `${r.kind} ${fmt(r.credits)}`).join(", ")} |`);
  }
  L.push("", "## What shipped (with receipts)", "");
  if (!doneTasks.length) L.push("- Nothing verified yet.");
  for (const t of doneTasks) L.push(`- **${t.dept} · ${t.title}:** ${t.artifacts.map((a) => `[${a}](${relLink(a)})`).join(", ")}`);
  L.push("", "## What failed or isn't verified", "");
  if (!unverified.length) L.push("- Nothing. Every claim matched a file.");
  for (const u of unverified) L.push(`- **${u.dept}, cycle ${u.cycle}, ${u.task || "unnamed task"}:** claimed ${u.checks.map((c) => `${c.file} (${!c.exists ? "missing" : !c.fresh ? "not written this run" : "empty"})`).join(", ") || "no file at all"}`);
  L.push("", "## Decisions for the board", "");
  const decisions = [...broke, ...asks];
  L.push(...(decisions.length ? decisions : ["- None right now."]));
  if (blocked.length) L.push("", "## Blocked", "", ...blocked);
  L.push("", "---", "", `_${company.credits.note}_`, "");
  return L.join("\n");
}

function relLink(a) {
  // Board reports live in company/board/, artifacts are given relative to the project root.
  return "../../" + a.replace(/^\.?\//, "");
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function hq(company, p) {
  const led = readLedger(p).filter((e) => e.kind === "run").slice(-12).reverse();
  const spent = company.departments.reduce((a, d) => a + d.credits.spent, 0);
  const latestStandup = join(p.standups, `cycle-${company.cycle}.md`);
  const standupText = existsSync(latestStandup) ? readFileSync(latestStandup, "utf8") : "No standup yet.";
  const cards = company.departments
    .map((d) => {
      const left = Math.max(0, balance(d));
      const fuel = pct(left, d.credits.granted);
      const done = d.tasks.filter((t) => t.status === "done").length;
      const color = d.status === "cut" ? "#9aa0a6" : fuel > 40 ? "#2e7d32" : fuel > 15 ? "#ef6c00" : "#c62828";
      return `<div class="card ${d.status === "cut" ? "cut" : ""}">
  <div class="row"><h3>${esc(d.name)}</h3><span class="pill">${esc(d.status)}</span></div>
  <p class="mission">${esc(d.mission)}</p>
  <div class="gauge" role="meter" aria-label="Credits left" aria-valuenow="${fuel}" aria-valuemin="0" aria-valuemax="100"><div style="width:${fuel}%;background:${color}"></div></div>
  <p class="meta">${esc(fmt(left))} of ${esc(fmt(d.credits.granted))} credits left · ${done}/${d.tasks.length} tasks shipped</p>
  <p class="meta">Skills: ${esc(d.skills.join(", ") || "none")}</p>
  <p class="meta">Next: ${esc(d.lastStatus?.next || "-")}</p>
</div>`;
    })
    .join("\n");
  const feed = led
    .map(
      (e) =>
        `<li><b>${esc(e.dept)}</b> · cycle ${esc(e.cycle)} · ${esc(fmt(e.credits))} credits · ${esc((e.audit || []).filter((a) => a.verified).length)} verified${e.killedBy ? ` · stopped by ${esc(e.killedBy)}` : ""}</li>`
    )
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(company.name)} HQ</title>
<style>
:root{color-scheme:light dark;--bg:#f7f7f5;--fg:#1d1d1b;--muted:#6b6b66;--card:#fff;--line:#e4e4df}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--fg:#ececea;--muted:#a3a39d;--card:#20201e;--line:#33332f}}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;background:var(--bg);color:var(--fg)}
header{padding:28px 32px 8px}h1{margin:0;font-size:26px}.goal{color:var(--muted);margin:4px 0 0}
.stats{display:flex;gap:28px;padding:12px 32px 4px;flex-wrap:wrap}.stat b{display:block;font-size:24px}.stat span{color:var(--muted);font-size:13px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px;padding:16px 32px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px}.card.cut{opacity:.55}
.row{display:flex;justify-content:space-between;align-items:center}h3{margin:0;font-size:17px}
.pill{font-size:12px;border:1px solid var(--line);border-radius:99px;padding:1px 8px;color:var(--muted)}
.mission{color:var(--muted);font-size:13px;min-height:2.6em}.meta{margin:6px 0 0;font-size:13px}
.gauge{height:10px;border-radius:99px;background:var(--line);overflow:hidden;margin-top:8px}.gauge div{height:100%}
section{padding:8px 32px 24px}h2{font-size:17px}ul{padding-left:18px}pre{white-space:pre-wrap;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;font-size:13px}
</style></head><body>
<header><h1>${esc(company.name)} HQ</h1><p class="goal">${esc(company.goal)}</p></header>
<div class="stats">
<div class="stat"><b>${esc(company.cycle)}</b><span>cycles run</span></div>
<div class="stat"><b>${esc(fmt(spent))} / ${esc(company.credits.total)}</b><span>credits spent</span></div>
<div class="stat"><b>${esc(fmt(company.credits.reserve))}</b><span>in reserve</span></div>
<div class="stat"><b>${esc(company.departments.reduce((a, d) => a + d.tasks.filter((t) => t.status === "done").length, 0))}</b><span>tasks shipped</span></div>
</div>
<div class="grid">${cards || "<p>No departments yet.</p>"}</div>
<section><h2>Latest standup</h2><pre>${esc(standupText)}</pre></section>
<section><h2>Recent runs</h2><ul>${feed || "<li>No runs yet.</li>"}</ul></section>
<section><p class="goal">${esc(company.credits.note)} Updated ${esc(new Date().toISOString().slice(0, 16).replace("T", " "))} UTC.</p></section>
</body></html>
`;
}

export function writeHq(company, p) {
  writeFileSync(p.hq, hq(company, p));
}
