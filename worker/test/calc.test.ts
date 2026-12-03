import { describe, expect, it } from "vitest";
import { evaluateExpression } from "../src/tools/calc";

describe("evaluateExpression", () => {
  it("evaluates arithmetic with operator precedence and parentheses", () => {
    expect(evaluateExpression("2 + 3 * 4")).toEqual({ ok: true, value: 14 });
    expect(evaluateExpression("(100 - 15) * 1.1")).toEqual({ ok: true, value: 93.5 });
    expect(evaluateExpression("2 ^ 10")).toEqual({ ok: true, value: 1024 });
    expect(evaluateExpression("-5 + 3 * -2")).toEqual({ ok: true, value: -11 });
    expect(evaluateExpression("0.1 + 0.2")).toEqual({ ok: true, value: 0.3 });
    expect(evaluateExpression("17 % 5")).toEqual({ ok: true, value: 2 });
  });

  it("rejects division by zero, code injection, and oversized expressions", () => {
    expect(evaluateExpression("10 / 0").ok).toBe(false);
    expect(evaluateExpression("process.exit(1)").ok).toBe(false);
    expect(evaluateExpression("1 + (2").ok).toBe(false);
    expect(evaluateExpression("").ok).toBe(false);
    expect(evaluateExpression("1+".repeat(110) + "1").ok).toBe(false);
  });
});
