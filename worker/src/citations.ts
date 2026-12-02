import { ABSTAIN } from "./prompt";

export type CitationCheck = { abstained: boolean; cited: number[] };

// One bracket group: "[1]", "[1, 2]", "[1,2;3]". "[1][2]" is simply two groups.
// Ranges ("[1-3]"), "[a]", "[]", "[1.5]" and "[-1]" are not citations.
const GROUP = /\[\s*(\d+(?:\s*[,;]\s*\d+)*)\s*\]/g;

// Anything else that looks like a citation: ASCII, full-width or CJK brackets around text
// containing a digit (ASCII or full-width), e.g. "[3-9]", "[2–7]", "[1, 7-9]", "［7］", "【7】".
// A match that is not a clean GROUP makes the answer abstain (it may point at a passage
// that does not exist, and the shown text would still carry it).
const LOOSE = /[\[［【][^\[\]［］【】]*[\d０-９][^\[\]［］【】]*[\]］】]/g;
const CLEAN = /^\[\s*\d+(?:\s*[,;]\s*\d+)*\s*\]$/;

const ABSTAIN_CORE = normalise(ABSTAIN);

function normalise(s: string): string {
  return s.normalize("NFC").trim().replace(/\.+$/, "").trim();
}

/**
 * Abstained when the answer is exactly ABSTAIN (NFC, trimmed, trailing period(s) and stray
 * [n] markers ignored), when it has no [n] marker at all, or when any n is outside
 * 1..passageCount, or when any bracket containing a digit is not a clean list of integers
 * (ranges, mixed groups, full-width brackets). `cited` lists the distinct n in order of first appearance, and is []
 * whenever abstained is true.
 */
export function validateCitations(answer: string, passageCount: number): CitationCheck {
  const stripped = answer.replace(GROUP, "");
  if (normalise(stripped) === ABSTAIN_CORE) return { abstained: true, cited: [] };

  const cited: number[] = [];
  let invalid = false;
  for (const m of answer.matchAll(LOOSE)) if (!CLEAN.test(m[0])) invalid = true;
  for (const m of answer.matchAll(GROUP)) {
    for (const part of m[1].split(/[,;]/)) {
      const n = Number(part.trim());
      if (!Number.isSafeInteger(n) || n < 1 || n > passageCount) invalid = true;
      else if (!cited.includes(n)) cited.push(n);
    }
  }
  if (invalid || cited.length === 0) return { abstained: true, cited: [] };
  return { abstained: false, cited };
}
