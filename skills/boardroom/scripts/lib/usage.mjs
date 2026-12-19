// Usage accounting for department runs, including runs we had to kill.
// A killed run never sends its final `result` event, so Claude Code's own
// total_cost_usd is missing. We rebuild it from (1) the usage on streamed
// assistant messages and (2) the session transcript Claude Code writes to
// ~/.claude/projects/<folder>/<session_id>.jsonl, whichever saw more.

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// US$ per token at list price. Estimates only: used when Claude Code's own
// total isn't available. Nothing is billed on a Claude plan.
const PRICES = {
  sonnet: { input: 3e-6, output: 15e-6, cacheWrite: 3.75e-6, cacheRead: 0.3e-6 },
  haiku: { input: 1e-6, output: 5e-6, cacheWrite: 1.25e-6, cacheRead: 0.1e-6 },
  opus: { input: 5e-6, output: 25e-6, cacheWrite: 6.25e-6, cacheRead: 0.5e-6 },
};

const FIELDS = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"];

// One message can arrive in several events; keep the largest count seen per field.
export function mergeUsage(map, id, usage) {
  if (!id || !usage) return;
  const prev = map.get(id) || {};
  const next = { ...prev };
  for (const f of FIELDS) next[f] = Math.max(prev[f] || 0, Number(usage[f]) || 0);
  map.set(id, next);
}

export function totals(map) {
  const t = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  for (const u of map.values()) {
    t.input += u.input_tokens || 0;
    t.output += u.output_tokens || 0;
    t.cacheWrite += u.cache_creation_input_tokens || 0;
    t.cacheRead += u.cache_read_input_tokens || 0;
  }
  return t;
}

export function costUsd(t, model = "sonnet") {
  const key = Object.keys(PRICES).find((k) => String(model).toLowerCase().includes(k)) || "sonnet";
  const p = PRICES[key];
  return t.input * p.input + t.output * p.output + t.cacheWrite * p.cacheWrite + t.cacheRead * p.cacheRead;
}

export function transcriptUsage(sessionId, projectsDir = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects")) {
  const map = new Map();
  if (!sessionId || !/^[\w-]+$/.test(sessionId) || !existsSync(projectsDir)) return map;
  let file = null;
  for (const d of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const f = join(projectsDir, d.name, `${sessionId}.jsonl`);
    if (existsSync(f)) {
      file = f;
      break;
    }
  }
  if (!file) return map;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      const m = e.message;
      if (e.type === "assistant" && m?.usage) mergeUsage(map, m.id || e.uuid, m.usage);
    } catch {
      /* skip partial line */
    }
  }
  return map;
}

// Pick the larger of the two views, so a kill never under-reports.
export function bestTotals(streamMap, sessionId, projectsDir) {
  const a = totals(streamMap);
  const b = totals(transcriptUsage(sessionId, projectsDir));
  const sum = (t) => t.input + t.output + t.cacheWrite + t.cacheRead;
  return sum(b) > sum(a) ? { ...b, source: "transcript" } : { ...a, source: "stream" };
}
