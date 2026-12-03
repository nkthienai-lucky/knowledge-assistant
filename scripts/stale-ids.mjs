// Vector ids that a reload would leave behind. `vectorize upsert` only overwrites ids that are
// still present, and the Worker answers from vector metadata without checking D1, so ids of
// chunks that disappeared must be deleted.
// Usage: node stale-ids.mjs docs <vectors.ndjson>            -> doc ids in the new file
//        node stale-ids.mjs stale <vectors.ndjson> <rows.json> -> stored ids missing from it
// <rows.json> is the output of `wrangler d1 execute --json` selecting `id` from chunks.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const rows = (ndjson) => ndjson.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l));

export function docIds(ndjson) {
  const ids = [...new Set(rows(ndjson).map((r) => String(r.metadata?.doc_id ?? "")))];
  for (const id of ids) if (!/^[0-9a-z-]{1,40}$/.test(id)) throw new Error("unexpected doc_id in vectors file");
  return ids;
}

export function staleIds(stored, ndjson) {
  const fresh = new Set(rows(ndjson).map((r) => r.id));
  return stored.filter((id) => !fresh.has(id));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, file, stored] = process.argv.slice(2);
  const ndjson = fs.readFileSync(file, "utf8");
  if (cmd === "docs") console.log(docIds(ndjson).join("\n"));
  else if (cmd === "stale") {
    const out = JSON.parse(fs.readFileSync(stored, "utf8"));
    console.log(staleIds(out.flatMap((r) => r.results ?? []).map((r) => r.id), ndjson).join("\n"));
  } else throw new Error("usage: stale-ids.mjs docs|stale <vectors.ndjson> [rows.json]");
}
