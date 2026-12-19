// Company state: everything lives as plain files in ./company/ so it's
// readable, version-controllable and resumable. No database.

import { mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const CREDIT_NOTE =
  "1 credit = 1 cent of list-price usage, as Claude Code reports it. Nothing is billed on a Claude plan: credits only measure how much of your plan's usage a department takes.";

export function paths(root = process.cwd()) {
  const dir = resolve(root, "company");
  return {
    root: resolve(root),
    dir,
    state: join(dir, "company.json"),
    charter: join(dir, "charter.md"),
    ledger: join(dir, "ledger.jsonl"),
    standups: join(dir, "standups"),
    board: join(dir, "board"),
    artifacts: join(dir, "artifacts"),
    runtime: join(dir, ".runtime"),
    hq: join(dir, "hq.html"),
    handbook: join(dir, "handbook.md"),
  };
}

export function exists(p = paths()) {
  return existsSync(p.state);
}

export function load(p = paths()) {
  if (!existsSync(p.state)) throw new Error("No company here yet. Run: boardroom init --goal \"...\"");
  return JSON.parse(readFileSync(p.state, "utf8"));
}

export function save(company, p = paths()) {
  company.updatedAt = new Date().toISOString();
  writeFileSync(p.state, JSON.stringify(company, null, 2) + "\n");
}

export function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "dept";
}

export function init({ goal, name, budget = 300, model = "sonnet", reservePct = 40 }, p = paths()) {
  if (existsSync(p.state)) throw new Error("A company already exists in ./company. Delete it or work in another folder.");
  for (const d of [p.dir, p.standups, p.board, p.artifacts, p.runtime]) mkdirSync(d, { recursive: true });
  const total = Math.round(Number(budget));
  const company = {
    name: name || "Untitled Co",
    goal,
    model,
    createdAt: new Date().toISOString(),
    cycle: 0,
    credits: { total, reserve: total, note: CREDIT_NOTE },
    reservePct,
    paused: null,
    departments: [],
    decisions: [],
  };
  save(company, p);
  writeFileSync(
    p.charter,
    `# ${company.name}: charter\n\n## Goal\n\n${goal}\n\n## Mission\n\n_The CEO fills this in._\n\n## Measurable goals\n\n1. \n2. \n3. \n\n## Two-week plan\n\n_The CEO fills this in._\n`
  );
  writeFileSync(p.ledger, "");
  if (!existsSync(p.handbook)) writeFileSync(p.handbook, "# Handbook\n\nLessons this company learned. The next company you start can inherit them.\n");
  writeFileSync(join(p.dir, ".gitignore"), ".runtime/\n");
  return company;
}

export function dept(company, id) {
  const d = company.departments.find((x) => x.id === id);
  if (!d) throw new Error(`No department "${id}". Departments: ${company.departments.map((x) => x.id).join(", ") || "none"}`);
  return d;
}

export function balance(d) {
  return Math.round((d.credits.granted - d.credits.spent) * 10) / 10;
}

export function addDept(company, { id, name, mission, skills = [], credits = 0, maxToolCalls = 25, writeAnywhere = false }) {
  const did = slug(id || name);
  if (company.departments.some((x) => x.id === did)) throw new Error(`Department "${did}" already exists.`);
  if (company.departments.filter((x) => x.status === "active").length >= 3)
    throw new Error("The MVP runs at most 3 active departments, to stay inside a Claude Pro plan. Cut one first.");
  const grant = Number(credits) || 0;
  if (grant > company.credits.reserve) throw new Error(`Only ${company.credits.reserve} credits left in reserve.`);
  company.credits.reserve -= grant;
  const d = {
    id: did,
    name: name || did,
    mission: mission || "",
    skills,
    status: "active",
    credits: { granted: grant, spent: 0 },
    rounds: grant ? [{ cycle: company.cycle, kind: "seed", credits: grant }] : [],
    maxToolCalls: Number(maxToolCalls),
    writeAnywhere: Boolean(writeAnywhere),
    tasks: [],
    lastStatus: null,
  };
  company.departments.push(d);
  return d;
}

export function addTask(company, deptId, { title, acceptance = "" }) {
  const d = dept(company, deptId);
  const n = company.departments.reduce((a, x) => a + x.tasks.length, 0) + 1;
  const t = { id: `t${n}`, title, acceptance, status: "todo", artifacts: [], verified: null, cycleDone: null };
  d.tasks.push(t);
  return t;
}

export function fund(company, deptId, credits, kind = "round") {
  const d = dept(company, deptId);
  const c = Number(credits);
  if (!(c > 0)) throw new Error("Credits must be a positive number.");
  if (c > company.credits.reserve) throw new Error(`Only ${company.credits.reserve} credits left in reserve.`);
  company.credits.reserve -= c;
  d.credits.granted += c;
  d.rounds.push({ cycle: company.cycle, kind, credits: c });
  if (d.status === "out-of-credits") d.status = "active";
  return d;
}

export function cut(company, deptId, reason = "") {
  const d = dept(company, deptId);
  const left = Math.max(0, balance(d));
  d.credits.granted -= left;
  company.credits.reserve += left;
  d.status = "cut";
  d.rounds.push({ cycle: company.cycle, kind: "cut", credits: -left, reason });
  return { dept: d, returned: left };
}

export function ledger(entry, p = paths()) {
  appendFileSync(p.ledger, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
}

export function readLedger(p = paths()) {
  if (!existsSync(p.ledger)) return [];
  return readFileSync(p.ledger, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
