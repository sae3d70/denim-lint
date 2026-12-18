import { Node, unwrap } from "./ast.js";

export interface ConstDef {
  name: string;
  expr: Node | null;
  scope: string | null; // contract name, or null for file-level
  immutable: boolean;
}

const UNITS: Record<string, bigint> = {
  wei: 1n,
  gwei: 10n ** 9n,
  ether: 10n ** 18n,
  seconds: 1n,
  minutes: 60n,
  hours: 3600n,
  days: 86400n,
  weeks: 604800n,
};

export function parseNumberLiteral(n: Node): bigint | null {
  if (n.type !== "NumberLiteral") return null;
  let s = String(n.number).replace(/_/g, "");
  try {
    let v: bigint;
    if (/^0x/i.test(s)) v = BigInt(s);
    else if (/[eE]/.test(s)) {
      const [m, e] = s.toLowerCase().split("e");
      const exp = Number(e);
      if (!Number.isInteger(exp) || exp < 0 || exp > 80) return null;
      if (m.includes(".")) {
        const [a, b] = m.split(".");
        const digits = a + b;
        const scale = exp - b.length;
        if (scale < 0) return null;
        v = BigInt(digits) * 10n ** BigInt(scale);
      } else v = BigInt(m) * 10n ** BigInt(exp);
    } else if (s.includes(".")) {
      return null;
    } else v = BigInt(s);
    if (n.subdenomination) {
      const u = UNITS[n.subdenomination];
      if (u === undefined) return null;
      v *= u;
    }
    return v;
  } catch {
    return null;
  }
}

/** Resolves constant expressions (literals, named constants, arithmetic) to a bigint. */
export class ConstResolver {
  private defs = new Map<string, ConstDef[]>();

  add(def: ConstDef) {
    const list = this.defs.get(def.name) ?? [];
    list.push(def);
    this.defs.set(def.name, list);
  }

  lookup(name: string, scope: string | null): ConstDef | null {
    const list = this.defs.get(name);
    if (!list) return null;
    const inScope = list.filter((d) => d.scope === scope);
    if (inScope.length === 1) return inScope[0];
    const fileLevel = list.filter((d) => d.scope === null);
    if (fileLevel.length === 1) return fileLevel[0];
    if (list.length === 1) return list[0];
    return null;
  }

  eval(node: Node | null | undefined, scope: string | null, seen = new Set<string>()): bigint | null {
    if (!node) return null;
    const n = unwrap(node);
    if (n.type === "NumberLiteral") return parseNumberLiteral(n);
    if (n.type === "Identifier") {
      const d = this.lookup(n.name, scope);
      if (!d || !d.expr || seen.has(n.name)) return null;
      const next = new Set(seen);
      next.add(n.name);
      return this.eval(d.expr, d.scope, next);
    }
    if (n.type === "UnaryOperation" && n.operator === "-") {
      const v = this.eval(n.subExpression, scope, seen);
      return v === null ? null : -v;
    }
    if (n.type === "BinaryOperation") {
      const a = this.eval(n.left, scope, seen);
      const b = this.eval(n.right, scope, seen);
      if (a === null || b === null) return null;
      try {
        switch (n.operator) {
          case "+": return a + b;
          case "-": return a - b;
          case "*": return a * b;
          case "/": return b === 0n ? null : a / b;
          case "%": return b === 0n ? null : a % b;
          case "**": return b < 0n || b > 256n ? null : a ** b;
          case "<<": return b < 0n || b > 256n ? null : a << b;
          case ">>": return b < 0n || b > 256n ? null : a >> b;
          default: return null;
        }
      } catch {
        return null;
      }
    }
    if (n.type === "FunctionCall" && n.expression?.type === "Identifier" && n.arguments?.length === 1) {
      // uint256(CONSTANT) style casts
      if (/^u?int\d*$/.test(n.expression.name)) return this.eval(n.arguments[0], scope, seen);
    }
    return null;
  }
}

export function formatDuration(seconds: number): string {
  if (!isFinite(seconds)) return "?";
  const s = Math.abs(seconds);
  const fmt = (v: number, unit: string) => {
    const r = Math.round(v * 100) / 100;
    return r + " " + unit + (r === 1 ? "" : "s");
  };
  if (s < 90) return fmt(s, "second");
  if (s < 90 * 60) return fmt(s / 60, "minute");
  if (s < 48 * 3600) return fmt(s / 3600, "hour");
  if (s < 730 * 86400) return fmt(s / 86400, "day");
  return fmt(s / (365 * 86400), "year");
}

export const PRE_DENIM_BLOCK_SECONDS = 2;
export const POST_DENIM_BLOCK_SECONDS = 0.2;
