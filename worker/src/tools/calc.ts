/**
 * Safe recursive-descent arithmetic evaluator (no eval / Function).
 * Supports +, -, *, /, %, ^, parentheses, unary +/-, and decimal numbers.
 */

const MAX_EXPR_CHARS = 200;

type Token =
  | { kind: "num"; value: number }
  | { kind: "op"; value: "+" | "-" | "*" | "/" | "%" | "^" }
  | { kind: "lparen" }
  | { kind: "rparen" };

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || ch === ".") {
      let j = i;
      let dots = 0;
      while (j < expr.length && ((expr[j] >= "0" && expr[j] <= "9") || expr[j] === ".")) {
        if (expr[j] === ".") dots += 1;
        if (dots > 1) throw new Error("invalid number");
        j += 1;
      }
      const raw = expr.slice(i, j);
      if (raw === ".") throw new Error("invalid number");
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new Error("number out of range");
      tokens.push({ kind: "num", value });
      i = j;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i += 1;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "%" || ch === "^") {
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }
    throw new Error(`unexpected character: ${ch}`);
  }
  return tokens;
}

class Parser {
  private pos = 0;
  constructor(private readonly tokens: Token[]) {}

  parse(): number {
    if (this.tokens.length === 0) throw new Error("empty expression");
    const val = this.expr();
    if (this.pos < this.tokens.length) throw new Error("unexpected trailing token");
    if (!Number.isFinite(val)) throw new Error("result is not finite");
    return val;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private expr(): number {
    let left = this.term();
    for (;;) {
      const t = this.peek();
      if (t?.kind === "op" && (t.value === "+" || t.value === "-")) {
        this.pos += 1;
        const right = this.term();
        left = t.value === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  }

  private term(): number {
    let left = this.power();
    for (;;) {
      const t = this.peek();
      if (t?.kind === "op" && (t.value === "*" || t.value === "/" || t.value === "%")) {
        this.pos += 1;
        const right = this.power();
        if ((t.value === "/" || t.value === "%") && right === 0) {
          throw new Error("division by zero");
        }
        left = t.value === "*" ? left * right : t.value === "/" ? left / right : left % right;
      } else {
        break;
      }
    }
    return left;
  }

  private power(): number {
    const base = this.unary();
    const t = this.peek();
    if (t?.kind === "op" && t.value === "^") {
      this.pos += 1;
      const exp = this.power(); // right-associative
      return Math.pow(base, exp);
    }
    return base;
  }

  private unary(): number {
    const t = this.peek();
    if (t?.kind === "op" && (t.value === "+" || t.value === "-")) {
      this.pos += 1;
      const v = this.unary();
      return t.value === "-" ? -v : v;
    }
    return this.primary();
  }

  private primary(): number {
    const t = this.peek();
    if (!t) throw new Error("unexpected end of expression");
    if (t.kind === "num") {
      this.pos += 1;
      return t.value;
    }
    if (t.kind === "lparen") {
      this.pos += 1;
      const v = this.expr();
      if (this.peek()?.kind !== "rparen") throw new Error("missing closing parenthesis");
      this.pos += 1;
      return v;
    }
    throw new Error("expected number or '('");
  }
}

export function evaluateExpression(expression: string): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof expression !== "string") return { ok: false, error: "expression must be a string" };
  const trimmed = expression.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_EXPR_CHARS) {
    return { ok: false, error: `expression must be 1..${MAX_EXPR_CHARS} characters` };
  }
  try {
    const tokens = tokenize(trimmed);
    const raw = new Parser(tokens).parse();
    // Avoid ugly IEEE-754 artefacts like 0.1 + 0.2 = 0.30000000000000004.
    const rounded = Math.abs(raw - Math.round(raw * 1e12) / 1e12) < 1e-12 ? Number(raw.toPrecision(12)) : raw;
    return { ok: true, value: rounded };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "invalid expression" };
  }
}
