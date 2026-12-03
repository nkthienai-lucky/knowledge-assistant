#!/usr/bin/env bash
# Measure Worker CPU time per request on staging.
#
# Usage: scripts/measure-cpu.sh <base-url> <n>
#   <base-url>  e.g. https://knowledge-assistant-staging.<account>.workers.dev
#   <n>         number of dev questions to send (1..200; cycles through the dev split)
#
# Runs `wrangler tail knowledge-assistant-staging --format json` in the background,
# sends <n> POST /api/ask requests (one at a time), then prints
# min / median / p90 / max cpuTime (ms) and how many requests took more than 10 ms.
# Acceptance for M1: median < 10 ms.
#
# STAGING_TOKEN comes from the environment or worker/.dev.vars; it is never printed.
# Needs node (for JSON) and a wrangler login with access to the staging Worker.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $0 <base-url> <n>" >&2
  exit 2
fi
base=${1%/}
n=$2
if [[ ! "$n" =~ ^[0-9]+$ ]] || (( n < 1 || n > 200 )); then
  echo "error: <n> must be an integer 1..200" >&2
  exit 2
fi

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
token=${STAGING_TOKEN:-}
if [[ -z "$token" && -f "$root/worker/.dev.vars" ]]; then
  token=$(sed -n 's/^STAGING_TOKEN=//p' "$root/worker/.dev.vars" | head -n1)
fi
if [[ -z "$token" ]]; then
  echo "error: STAGING_TOKEN is not set (env or worker/.dev.vars)" >&2
  exit 1
fi

questions="$root/../docs-qa/eval/protocol-v2/questions.jsonl"
if [[ ! -f "$questions" ]]; then
  echo "error: $questions not found" >&2
  exit 1
fi
mapfile -t dev < <(node -e '
  const fs = require("fs");
  for (const l of fs.readFileSync(process.argv[1], "utf8").split("\n")) {
    if (!l.trim()) continue;
    const r = JSON.parse(l);
    if (r.split === "dev") console.log(JSON.stringify(r.text));
  }' "$questions")
if (( ${#dev[@]} == 0 )); then
  echo "error: no dev questions found" >&2
  exit 1
fi

tmp=$(mktemp -d)
tail_pid=
cleanup() {
  [[ -n "$tail_pid" ]] && kill -- "-$tail_pid" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

# setsid: the tail gets its own process group, so the group kill also reaches the node child.
(cd "$root/worker" && exec setsid npx wrangler tail knowledge-assistant-staging --format json) \
  >"$tmp/tail.jsonl" 2>"$tmp/tail.err" &
tail_pid=$!
# `wrangler tail` prints no "connected" marker with --format json, so probe with
# the open health route until the first event arrives (up to ~60 s).
connected=0
for _ in $(seq 1 30); do
  kill -0 "$tail_pid" 2>/dev/null || { echo "error: wrangler tail exited" >&2; cat "$tmp/tail.err" >&2; exit 1; }
  curl -s -o /dev/null --max-time 10 "$base/api/health" || true
  sleep 2
  if [[ -s "$tmp/tail.jsonl" ]]; then connected=1; break; fi
done
if (( connected == 0 )); then
  echo "error: wrangler tail never delivered an event" >&2
  cat "$tmp/tail.err" >&2
  exit 1
fi

ok=0
for ((i = 0; i < n; i++)); do
  q=${dev[$((i % ${#dev[@]}))]}
  body=$(node -e 'console.log(JSON.stringify({question: JSON.parse(process.argv[1])}))' "$q")
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 90 -X POST \
    -H "Authorization: Bearer $token" -H 'content-type: application/json' \
    -d "$body" "$base/api/ask" || true)
  if [[ "$code" == 200 ]]; then ok=$((ok + 1)); else echo "request $((i + 1)): HTTP $code" >&2; fi
done
echo "sent $n requests, $ok returned HTTP 200"

# Give the tail a moment to flush the last events.
sleep 5
kill -- "-$tail_pid" 2>/dev/null || true
tail_pid=

node -e '
  const fs = require("fs");
  const cpu = [];
  const outcomes = {};
  // The tail prints pretty-printed JSON objects back to back (not one per line):
  // split them by tracking brace depth outside of strings.
  const text = fs.readFileSync(process.argv[1], "utf8");
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === "\"") inStr = false;
      continue;
    }
    if (c === "\"") inStr = true;
    else if (c === "{") { if (depth++ === 0) start = i; }
    else if (c === "}" && --depth === 0) {
      let e;
      try { e = JSON.parse(text.slice(start, i + 1)); } catch { continue; }
      const url = e.event && e.event.request && e.event.request.url;
      if (url && url.includes("/api/ask") && typeof e.cpuTime === "number") {
        cpu.push(e.cpuTime);
        outcomes[e.outcome] = (outcomes[e.outcome] || 0) + 1;
      }
    }
  }
  if (cpu.length === 0) { console.error("no cpuTime events captured"); process.exit(1); }
  cpu.sort((a, b) => a - b);
  const q = (p) => cpu[Math.min(cpu.length - 1, Math.ceil(p * cpu.length) - 1)];
  const median = cpu.length % 2 ? cpu[(cpu.length - 1) / 2] : (cpu[cpu.length / 2 - 1] + cpu[cpu.length / 2]) / 2;
  console.log(`events: ${cpu.length}`);
  console.log(`cpuTime ms  min ${cpu[0]}  median ${median}  p90 ${q(0.9)}  max ${cpu[cpu.length - 1]}`);
  console.log("outcomes: " + JSON.stringify(outcomes));
  console.log(`requests over 10 ms: ${cpu.filter((x) => x > 10).length}`);
  console.log(median < 10 ? "median < 10 ms: PASS" : "median < 10 ms: FAIL");
' "$tmp/tail.jsonl"
