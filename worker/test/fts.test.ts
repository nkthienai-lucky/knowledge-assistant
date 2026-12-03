import { describe, expect, it } from "vitest";
import { ftsQuery } from "../src/fts";
import { rrf } from "../src/retrieval";

describe("rrf", () => {
  it("ranks ids appearing in both lists first", () => {
    expect(rrf([["a", "b"], ["b", "c"]])[0]).toBe("b");
  });

  it("returns every id once", () => {
    expect(rrf([["a", "b"], ["b", "c"]]).sort()).toEqual(["a", "b", "c"]);
  });

  it("keeps first-seen order on ties and handles empty input", () => {
    expect(rrf([["a"], ["b"]])).toEqual(["a", "b"]);
    expect(rrf([])).toEqual([]);
    expect(rrf([[], []])).toEqual([]);
  });

  it("uses k=60 by default and honours an explicit k", () => {
    // b: rank 1 in list one, rank 0 in list two; a: rank 0 in list one only.
    // k=60: b = 1/62 + 1/61 > a = 1/61. With a huge k the ordering is unchanged.
    expect(rrf([["a", "b"], ["b"]])).toEqual(["b", "a"]);
    expect(rrf([["a", "b"], ["b"]], 1000)).toEqual(["b", "a"]);
  });
});

describe("ftsQuery", () => {
  it("neutralises operators", () => {
    expect(ftsQuery(`don't "x" AND NEAR( *`)).toBe(`"don" OR "t" OR "x" OR "AND" OR "NEAR"`);
  });

  it("returns null for punctuation-only input", () => {
    expect(ftsQuery("?!")).toBeNull();
    expect(ftsQuery("")).toBeNull();
    expect(ftsQuery("   ")).toBeNull();
  });

  it("normalises NFD input to NFC", () => {
    const nfd = "Việt".normalize("NFD");
    expect(nfd).not.toBe(nfd.normalize("NFC"));
    expect(ftsQuery(nfd)).toBe(`"${nfd.normalize("NFC")}"`);
  });

  it("keeps digits and non-Latin letters", () => {
    expect(ftsQuery("v2 привет 42")).toBe(`"v2" OR "привет" OR "42"`);
  });
});
