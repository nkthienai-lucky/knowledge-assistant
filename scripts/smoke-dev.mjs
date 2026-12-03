#!/usr/bin/env node
// Smoke test on the 24 dev questions (not the official eval, which is M2).
//
// Usage: node scripts/smoke-dev.mjs <base-url>
//
// Reads ../docs-qa/eval/protocol-v2/questions.jsonl, keeps split == "dev", and POSTs
// each question to <base-url>/api/ask. Normal questions pass when a cited source page
// range intersects gold_pages; category "out_of_scope" passes when `done.abstained`
// is true. Prints one row per question and totals. STAGING_TOKEN comes from the
// environment or worker/.dev.vars and is never printed.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const base = (process.argv[2] ?? "").replace(/\/+$/, "");
if (!base) {
  console.error("usage: node scripts/smoke-dev.mjs <base-url>");
  process.exit(2);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function loadToken() {
  if (process.env.STAGING_TOKEN) return process.env.STAGING_TOKEN;
  try {
    const m = readFileSync(join(root, "worker", ".dev.vars"), "utf8").match(/^STAGING_TOKEN=(.*)$/m);
    if (m && m[1].trim()) return m[1].trim();
  } catch {}
  return "";
}
const token = loadToken();
if (!token) {
  console.error("error: STAGING_TOKEN is not set (env or worker/.dev.vars)");
  process.exit(1);
}

const questions = readFileSync(join(root, "..", "docs-qa", "eval", "protocol-v2", "questions.jsonl"), "utf8")
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l))
  .filter((r) => r.split === "dev");

// Parse an SSE body into [{event, data}].
function parseSse(text) {
  const events = [];
  for (const block of text.replace(/\r\n?/g, "\n").split("\n\n")) {
    let event = "message";
    const data = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length) {
      try {
        events.push({ event, data: JSON.parse(data.join("\n")) });
      } catch {
        events.push({ event, data: null });
      }
    }
  }
  return events;
}

async function ask(text) {
  const res = await fetch(`${base}/api/ask`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ question: text }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) return { error: `http_${res.status}` };
  const events = parseSse(await res.text());
  const err = events.find((e) => e.event === "error");
  if (err) return { error: err.data?.code ?? "error" };
  const sources = events.find((e) => e.event === "sources")?.data ?? [];
  const done = events.find((e) => e.event === "done")?.data;
  if (!done) return { error: "no_done" };
  return { sources: Array.isArray(sources) ? sources : [], done };
}

const rows = [];
let pageHits = 0;
let normal = 0;
let oosAbstained = 0;
let oos = 0;
let errors = 0;
let truncated = 0;
const wall = [];

for (const q of questions) {
  const t0 = Date.now();
  let r;
  try {
    r = await ask(q.text);
  } catch (e) {
    r = { error: e?.name === "TimeoutError" ? "timeout" : "fetch_failed" };
  }
  const ms = Date.now() - t0;
  wall.push(ms);
  if (r.done?.truncated) truncated++;
  const isOos = q.category === "out_of_scope";
  if (isOos) oos++;
  else normal++;
  let verdict;
  let detail = "";
  if (r.error) {
    errors++;
    verdict = "ERROR";
    detail = r.error;
  } else if (isOos) {
    const ok = r.done.abstained === true;
    if (ok) oosAbstained++;
    verdict = ok ? "ok" : "FAIL";
    detail = `abstained=${r.done.abstained}`;
  } else {
    const cited = new Set(r.done.cited ?? []);
    const gold = new Set(q.gold_pages);
    // A cited source counts when its page range intersects gold_pages.
    const hit = r.sources.some((s) => {
      if (!cited.has(s.n)) return false;
      for (let p = s.pageStart; p <= s.pageEnd; p++) if (gold.has(p)) return true;
      return false;
    });
    if (hit) pageHits++;
    verdict = hit ? "ok" : "FAIL";
    const pages = r.sources.filter((s) => cited.has(s.n)).map((s) => `${s.pageStart}-${s.pageEnd}`).join(",");
    detail = `abstained=${r.done.abstained} cited_pages=[${pages}] gold=[${q.gold_pages}]`;
  }
  rows.push([q.id, q.category, verdict, `${ms}ms`, detail]);
  console.log(rows[rows.length - 1].join("\t"));
}

console.log("");
console.log(`dev questions: ${questions.length} (errors: ${errors})`);
console.log(`cited page intersects gold_pages: ${pageHits}/${normal}`);
console.log(`out_of_scope abstained: ${oosAbstained}/${oos}`);
console.log(`truncated: ${truncated}`);
wall.sort((a, b) => a - b);
console.log(`wall time ms: median ${wall[Math.floor(wall.length / 2)]}, max ${wall[wall.length - 1]}`);
process.exit(errors > 0 ? 1 : 0);
