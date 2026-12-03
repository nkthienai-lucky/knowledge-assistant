/**
 * Turns free text into a safe FTS5 MATCH expression: NFC-normalised Unicode
 * letter/number runs, each wrapped in double quotes (so FTS5 operators such as
 * AND, NEAR, `*` and `:` are plain terms), joined with OR. Returns null when no
 * term is left. Quotes cannot appear inside a term, so no escaping is needed.
 */
export function ftsQuery(q: string): string | null {
  const terms = q.normalize("NFC").match(/[\p{L}\p{N}]+/gu);
  if (!terms) return null;
  return terms.map((t) => `"${t}"`).join(" OR ");
}
