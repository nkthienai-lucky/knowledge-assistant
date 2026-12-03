import { describe, expect, it } from "vitest";
import { validateCitations } from "../src/citations";
import { ABSTAIN } from "../src/prompt";

describe("validateCitations", () => {
  it("[1][2] with 5 passages -> not abstained, cited [1,2]", () => {
    expect(validateCitations("Fact A [1][2].", 5)).toEqual({ abstained: false, cited: [1, 2] });
  });

  it("[7] with 5 passages -> abstained", () => {
    const r = validateCitations("Fact A [7].", 5);
    expect(r.abstained).toBe(true);
    expect(r.cited).toEqual([]);
  });

  it("any out-of-range marker abstains even when others are valid", () => {
    expect(validateCitations("A [1]. B [6].", 5).abstained).toBe(true);
    expect(validateCitations("A [0].", 5).abstained).toBe(true);
  });

  it("no markers -> abstained", () => {
    expect(validateCitations("An answer with no sources.", 5)).toEqual({ abstained: true, cited: [] });
  });

  it("exact ABSTAIN text -> abstained", () => {
    expect(validateCitations(ABSTAIN, 5).abstained).toBe(true);
  });

  it("ABSTAIN tolerates whitespace, missing final period, NFD and stray marker", () => {
    expect(validateCitations(`  ${ABSTAIN}\n`, 5).abstained).toBe(true);
    expect(validateCitations(ABSTAIN.replace(/\.$/, ""), 5).abstained).toBe(true);
    expect(validateCitations(ABSTAIN.normalize("NFD"), 5).abstained).toBe(true);
    expect(validateCitations(`${ABSTAIN} [1]`, 5)).toEqual({ abstained: true, cited: [] });
  });

  it("a partial answer starting with the abstain words is not an abstention", () => {
    expect(validateCitations(`${ABSTAIN} Tuy nhiên, X là Y [2].`, 5)).toEqual({
      abstained: false,
      cited: [2],
    });
  });

  it("grouped forms [1, 2] and [1,2;3] count each number", () => {
    expect(validateCitations("A [1, 2].", 5)).toEqual({ abstained: false, cited: [1, 2] });
    expect(validateCitations("A [1,2; 3].", 5)).toEqual({ abstained: false, cited: [1, 2, 3] });
  });

  it("grouped form with an out-of-range member abstains", () => {
    expect(validateCitations("A [1, 9].", 5).abstained).toBe(true);
  });

  it("dedupes and keeps first-appearance order", () => {
    expect(validateCitations("A [3]. B [1]. C [3][1].", 5).cited).toEqual([3, 1]);
  });

  it("ignores non-citation brackets", () => {
    expect(validateCitations("See [a] and [] and [1.5] and [-1].", 5)).toEqual({ abstained: true, cited: [] });
    expect(validateCitations("List [a] then fact [2].", 5).cited).toEqual([2]);
  });

  it("zero passages: any marker is out of range", () => {
    expect(validateCitations("A [1].", 0).abstained).toBe(true);
  });

  it("huge numbers are out of range, not accepted", () => {
    expect(validateCitations("A [99999999999999999999999].", 5).abstained).toBe(true);
  });

  it("unrecognised digit-bearing bracket forms abstain even next to a valid citation", () => {
    for (const bad of ["[3-9]", "[2\u20137]", "[1, 7-9]", "\uFF3B7\uFF3D", "\u30107\u3011", "[1.5]", "[\uFF17]"]) {
      expect(validateCitations(`A [1]. B ${bad}.`, 5), bad).toEqual({ abstained: true, cited: [] });
      expect(validateCitations(`B ${bad}.`, 5), bad).toEqual({ abstained: true, cited: [] });
    }
    expect(validateCitations("A [1]. B [3-9].", 5)).toEqual({ abstained: true, cited: [] });
  });

  it("brackets without digits and a stray opener before a clean group stay harmless", () => {
    expect(validateCitations("See [note] and [] then [2].", 5)).toEqual({ abstained: false, cited: [2] });
    expect(validateCitations("[see: x [2]", 5)).toEqual({ abstained: false, cited: [2] });
  });
});
