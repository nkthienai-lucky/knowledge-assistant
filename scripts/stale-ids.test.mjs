import assert from "node:assert/strict";
import test from "node:test";
import { docIds, staleIds } from "./stale-ids.mjs";

const nd = (...ids) => ids.map((id) => JSON.stringify({ id, metadata: { doc_id: id.split(":")[0] } })).join("\n") + "\n";

test("doc ids come from the new vectors", () => {
  assert.deepEqual(docIds(nd("aa:00000", "aa:00001", "bb:00000")), ["aa", "bb"]);
});

test("stale ids are the stored ones that the new file no longer has", () => {
  assert.deepEqual(staleIds(["aa:00000", "aa:00001", "aa:00002"], nd("aa:00000")), ["aa:00001", "aa:00002"]);
  assert.deepEqual(staleIds([], nd("aa:00000")), []);
});

test("refuses a doc id that is not plain hex", () => {
  assert.throws(() => docIds(nd("x' OR 1=1:00000")), /doc_id/);
});
