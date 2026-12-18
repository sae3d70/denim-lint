import { Finding, RULES, RuleId } from "./model.js";

export const OFFCHAIN_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py", ".rs", ".go", ".json", ".toml", ".yaml", ".yml", ".env",
]);

interface Pattern {
  rule: RuleId;
  re: RegExp;
}

const PATTERNS: Pattern[] = [
  { rule: "flashblocks-subscription", re: /["'`](newFlashblocks|newFlashblockTransactions|pendingLogs)["'`]/g },
  { rule: "flashblocks-endpoint", re: /wss?:\/\/(?:mainnet|sepolia)\.flashblocks\.base\.org[^\s"'`]*/g },
  { rule: "pending-block-tag", re: /\b(?:blockTag|blockNumber|block_tag|block_number|defaultBlock)\s*[:=]\s*["'`]pending["'`]/g },
  { rule: "pending-block-tag", re: /\bget_?[bB]lock(?:_by_number|ByNumber)?\(\s*["'`]pending["'`]/g },
  {
    rule: "pending-block-tag",
    re: /["'`](?:eth_getBlockByNumber|eth_getBalance|eth_getTransactionCount|eth_call|eth_estimateGas|eth_getBlockTransactionCountByNumber)["'`]\s*,\s*(?:params\s*[:=]\s*)?\[?[^\]]*?["'`]pending["'`]/g,
  },
];

function lineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function position(starts: number[], index: number): { line: number; column: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: index - starts[lo] + 1 };
}

/** Blank out comments while keeping offsets and newlines stable. */
export function maskComments(source: string, ext: string): string {
  if (ext === ".json") return source;
  const hash = [".py", ".toml", ".yaml", ".yml", ".env"].includes(ext);
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i];
    const d = source[i + 1];
    if (!hash && c === "/" && d === "/") {
      while (i < n && source[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (!hash && c === "/" && d === "*") {
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i++;
      }
      out += "  ";
      i += 2;
      continue;
    }
    if (hash && c === "#") {
      while (i < n && source[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      out += c;
      i++;
      while (i < n && source[i] !== q) {
        if (source[i] === "\\" && i + 1 < n) {
          out += source[i] + source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === "\n" && q !== "`") break;
        out += source[i];
        i++;
      }
      if (i < n) {
        out += source[i];
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

export function scanOffchain(source: string, file: string, ext: string): Finding[] {
  const findings: Finding[] = [];
  if (/denim-lint-disable-file/.test(source)) return findings;
  const masked = maskComments(source, ext);
  const starts = lineStarts(source);
  const lines = source.split("\n");
  const seen = new Set<string>();
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = p.re.exec(masked))) {
      const pos = position(starts, m.index);
      const key = p.rule + ":" + pos.line;
      if (seen.has(key)) continue;
      seen.add(key);
      const lineText = lines[pos.line - 1] ?? "";
      if (/denim-lint-disable-line/.test(lineText)) continue;
      if (pos.line > 1 && /denim-lint-disable-next-line/.test(lines[pos.line - 2] ?? "")) continue;
      findings.push({
        rule: p.rule,
        severity: RULES[p.rule].severity,
        file,
        line: pos.line,
        column: pos.column,
        snippet: lineText.trim().slice(0, 140),
      });
    }
  }
  return findings.sort((a, b) => a.line - b.line || a.column - b.column);
}
