// Concurrent load test for /api/ask on staging.
// Usage: node scripts/load-test.mjs <base-url> <total> <concurrency>
// STATUS token from worker/.dev.vars (never printed). Prints HTTP status counts, `done` events,
// SSE `error` codes and wall times. A Workers CPU kill (error 1102) would show up as a non-200 status.
import fs from "node:fs";
const base = process.argv[2], total = +process.argv[3], conc = +process.argv[4];
const token = fs.readFileSync(new URL("../worker/.dev.vars", import.meta.url), "utf8").match(/^STAGING_TOKEN=(.*)$/m)[1];
const qs = fs.readFileSync(new URL("../../docs-qa/eval/protocol-v2/questions.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean).map(JSON.parse).filter((r) => r.split === "dev").map((r) => r.text);
const stat = { http: {}, done: 0, error: {}, ms: [] };
let next = 0;
async function worker() {
  while (next < total) {
    const i = next++;
    const t0 = Date.now();
    try {
      const res = await fetch(base + "/api/ask", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ question: qs[i % qs.length] }), signal: AbortSignal.timeout(120000) });
      stat.http[res.status] = (stat.http[res.status] || 0) + 1;
      const text = await res.text();
      if (/event: done/.test(text)) stat.done++;
      const m = /event: error\ndata: (\{.*\})/.exec(text);
      if (m) stat.error[m[1]] = (stat.error[m[1]] || 0) + 1;
    } catch (e) { stat.http["client_" + e.name] = (stat.http["client_" + e.name] || 0) + 1; }
    stat.ms.push(Date.now() - t0);
  }
}
const t0 = Date.now();
await Promise.all(Array.from({ length: conc }, worker));
stat.ms.sort((a, b) => a - b);
console.log(JSON.stringify({ total, conc, wallMs: Date.now() - t0, http: stat.http, done: stat.done, error: stat.error, p50: stat.ms[stat.ms.length >> 1], p95: stat.ms[Math.floor(stat.ms.length * 0.95)], max: stat.ms.at(-1) }));
