import parser from "@solidity-parser/parser";
import {
  Node,
  buildParents,
  childrenOf,
  columnOf,
  containsNode,
  enclosing,
  isBlockNumber,
  isBlockTimestamp,
  lineOf,
  parentExpr,
  snippet,
  unwrap,
  walk,
} from "./ast.js";
import { ConstDef, ConstResolver, EvalContext, POST_DENIM_BLOCK_SECONDS, PRE_DENIM_BLOCK_SECONDS, formatDuration } from "./constants.js";
import { Finding, ParseProblem, RULES, RuleId, Timing } from "./model.js";

const CMP = new Set(["<", ">", "<=", ">=", "==", "!="]);
const ORDER_CMP = new Set(["<", ">", "<=", ">="]);
const PERIOD_WORDS =
  /(delay|period|duration|cooldown|timelock|timeout|interval|window|deadline|expir|wait|maturity|cliff|vesting|frequency|epoch|grace|limit|threshold|halving)/i;
const RATE_WORDS = /(per_?block|perblock|rate|reward|emission|apr|interest|slope|speed|inflation|fee)/i;
const HISTORY_2935 = /(0x0*f90827f1c53a10cb7a02335b175320002935|HISTORY_STORAGE|BLOCKHASH_HISTORY|BLOCK_HASH_HISTORY|EIP.?2935|HistoryStorage)/i;
const GOV_BASE = /^(Governor|ERC20Votes|Votes$|GovernorVotes|GovernorSettings)/;
const CLOCK_CASTS = new Set(["uint32", "uint48", "uint40", "uint64", "SafeCast"]);

type Kind = "number" | "delta" | "future";

interface ValueRef {
  /** block.number occurrences that produced this value */
  origins: Node[];
  kind: Kind;
  /** expression that holds the block count, when known */
  countExpr?: Node;
  /** where the value was stored, for related locations */
  storedAt?: Node;
  storedName?: string;
  storedFile?: string;
  storedSource?: string;
}

interface RelatedRef {
  node: Node;
  file?: string;
  source?: string;
}

export interface ContractMeta {
  name: string;
  file: string;
  kind: string;
  bases: string[];
  hasClockOverride: boolean;
  clockUsesTimestamp: boolean;
  stateVarNames: Set<string>;
}

export interface CrossFileContext {
  importedFiles: Set<string>;
  ancestorsByContract: Map<string, string[]>;
  contracts: Map<string, ContractMeta[]>;
  inheritedSyms?: Symbols;
}

interface Sym {
  refs: ValueRef[];
  assigned: boolean;
}

interface Symbols {
  vars: Map<string, Sym>;
  /** functions/modifiers whose return value carries a block reference */
  returns: Map<string, ValueRef[]>;
  /** public state vars / functions of each contract, filled in pass 0 */
  members: Map<string, Map<string, ValueRef[]>>;
  futureNames: Set<string>;
  rateNames?: Set<string>;
}

interface FileCtx {
  file: string;
  source: string;
  consts: ConstResolver;
  findings: Finding[];
  parents: Map<Node, Node>;
  syms: Symbols;
  crossFile?: CrossFileContext;
  /** suppressions */
  disabledLines: Set<number>;
  disabledRulesByLine: Map<number, Set<string>>;
  fileDisabled: boolean;
  /** assembly ranges to skip duplicate handling */
}

function evalContextFor(ctx: FileCtx, scope: string | null): EvalContext | undefined {
  if (!ctx.crossFile) return { file: ctx.file };
  return {
    file: ctx.file,
    ancestors: scope ? ctx.crossFile.ancestorsByContract.get(scope) : undefined,
    importedFiles: ctx.crossFile.importedFiles,
  };
}

function refRelated(r: ValueRef | undefined): RelatedRef | null {
  if (!r?.storedAt) return null;
  return { node: r.storedAt, file: r.storedFile, source: r.storedSource };
}

function refsRelated(refs: ValueRef[]): RelatedRef[] {
  return refs.map(refRelated).filter((x): x is RelatedRef => x !== null);
}

export function cloneSymbols(src: Symbols): Symbols {
  const vars = new Map<string, Sym>();
  for (const [k, v] of src.vars) vars.set(k, { refs: [...v.refs], assigned: v.assigned });
  const returns = new Map<string, ValueRef[]>();
  for (const [k, v] of src.returns) returns.set(k, [...v]);
  const members = new Map<string, Map<string, ValueRef[]>>();
  for (const [k, m] of src.members) {
    const copy = new Map<string, ValueRef[]>();
    for (const [mk, mv] of m) copy.set(mk, [...mv]);
    members.set(k, copy);
  }
  return {
    vars,
    returns,
    members,
    futureNames: new Set(src.futureNames),
    rateNames: new Set(src.rateNames ?? []),
  };
}

function emptySyms(): Symbols {
  return { vars: new Map(), returns: new Map(), members: new Map(), futureNames: new Set(), rateNames: new Set() };
}

function contractName(n: Node, parents: Map<Node, Node>): string | undefined {
  return enclosing(n, parents, ["ContractDefinition"])?.name;
}

function functionName(n: Node, parents: Map<Node, Node>): string | undefined {
  const f = enclosing(n, parents, ["FunctionDefinition", "ModifierDefinition"]);
  if (!f) return undefined;
  if (f.type === "ModifierDefinition") return "modifier " + f.name;
  if (f.isConstructor) return "constructor";
  if (f.isReceiveEther) return "receive";
  if (f.isFallback) return "fallback";
  return f.name ?? undefined;
}

function collectSuppressions(root: Node, source: string, ctx: FileCtx) {
  const comments: Node[] = root.comments ?? [];
  const lines = source.split("\n");
  for (const c of comments) {
    const text = String(c.value ?? "");
    const m = text.match(/denim-lint-disable(-next-line|-line|-file)?(?:\s+([\w-]+(?:\s*,\s*[\w-]+)*))?/);
    if (!m) continue;
    const rules = m[2] ? new Set(m[2].split(/\s*,\s*/)) : null;
    const line = c.loc?.start.line ?? 1;
    if (m[1] === "-file" || !m[1]) {
      if (m[1] === "-file" || !rules) ctx.fileDisabled = true;
      continue;
    }
    let target = line;
    if (m[1] === "-next-line") target = line + 1;
    else {
      // -line: only if the comment is on the same line as code
      const before = (lines[line - 1] ?? "").slice(0, c.loc?.start.column ?? 0).trim();
      if (!before) target = line;
    }
    if (!rules) ctx.disabledLines.add(target);
    else {
      const set = ctx.disabledRulesByLine.get(target) ?? new Set<string>();
      for (const r of rules) set.add(r);
      ctx.disabledRulesByLine.set(target, set);
    }
  }
}

function timingFor(count: bigint | null): Timing | undefined {
  if (count === null || count < 0n) return undefined;
  const n = Number(count);
  return {
    blocks: count.toLocaleString("en-US"),
    before: formatDuration(n * PRE_DENIM_BLOCK_SECONDS),
    after: formatDuration(n * POST_DENIM_BLOCK_SECONDS),
  };
}

function addFinding(
  ctx: FileCtx,
  rule: RuleId,
  node: Node,
  opts: { detail?: string; countExpr?: Node | null; scope?: string | null; related?: (Node | RelatedRef)[]; snippetNode?: Node } = {},
) {
  const line = lineOf(node);
  if (ctx.fileDisabled || ctx.disabledLines.has(line)) return;
  if (ctx.disabledRulesByLine.get(line)?.has(rule)) return;
  const scope = opts.scope !== undefined ? opts.scope : contractName(node, ctx.parents) ?? null;
  const count = opts.countExpr ? ctx.consts.eval(opts.countExpr, scope, new Set(), evalContextFor(ctx, scope)) : null;
  const f: Finding = {
    rule,
    severity: RULES[rule].severity,
    file: ctx.file,
    line,
    column: columnOf(node),
    contract: contractName(node, ctx.parents),
    function: functionName(node, ctx.parents),
    snippet: snippet(ctx.source, opts.snippetNode ?? node),
    detail: opts.detail,
    timing: timingFor(count),
  };
  if (opts.related?.length) {
    f.related = opts.related
      .map((r) => ("node" in r ? r : { node: r }))
      .filter((r) => r.node !== node || (r.file && r.file !== ctx.file))
      .map((r) => ({
        file: r.file ?? ctx.file,
        line: lineOf(r.node),
        snippet: snippet(r.source ?? ctx.source, r.node),
      }));
  }
  // de-duplicate identical findings on the same spot
  if (ctx.findings.some((x) => x.rule === f.rule && x.line === f.line && x.column === f.column && x.file === f.file)) return;
  ctx.findings.push(f);
}

function isHistory2935Call(n: Node, source: string): boolean {
  if (n.type !== "FunctionCall") return false;
  const callee = unwrap(n.expression);
  const name = callee.type === "Identifier" ? callee.name : callee.type === "MemberAccess" ? callee.memberName : "";
  if (!/^(get|getBlockHash|blockHash)$/i.test(name)) return false;
  if (callee.type === "MemberAccess") {
    const recv = snippet(source, callee.expression, 200);
    if (HISTORY_2935.test(recv)) return true;
    if (callee.expression?.type === "FunctionCall") {
      const inner = snippet(source, callee.expression, 200);
      if (HISTORY_2935.test(inner)) return true;
    }
  }
  return false;
}

/** Evaluate the block-derived meaning of an expression. */
function evalRefs(expr: Node | null | undefined, ctx: FileCtx, scope: Symbols): ValueRef[] {
  if (!expr) return [];
  const n = unwrap(expr);
  if (isBlockNumber(n)) return [{ origins: [n], kind: "number" }];
  if (n.type === "Identifier") {
    const s = scope.vars.get(n.name);
    if (s && s.refs.length) return s.refs;
    // state variable getters without ()
    return [];
  }
  if (n.type === "BinaryOperation") {
    const L = evalRefs(n.left, ctx, scope);
    const R = evalRefs(n.right, ctx, scope);
    if (n.operator === "+") {
      if (L.length && !R.length) return L.map((r) => ({ ...r, kind: "future", countExpr: r.countExpr ?? n.right }));
      if (R.length && !L.length) return R.map((r) => ({ ...r, kind: "future", countExpr: r.countExpr ?? n.left }));
      return [...L, ...R];
    }
    if (n.operator === "-") {
      if (L.length && !R.length) {
        return L.map((r) =>
          r.kind === "future" ? { ...r, kind: "future" } : { ...r, kind: "delta", countExpr: n.right },
        );
      }
      if (R.length && !L.length) {
        // N - x or start - block.number: remaining distance
        return R.map((r) => ({ ...r, kind: "delta" }));
      }
      return [];
    }
    return [...L, ...R];
  }
  if (n.type === "FunctionCall") {
    const callee = unwrap(n.expression);
    if (callee.type === "Identifier") {
      if (/^u?int\d*$/.test(callee.name) && n.arguments?.length === 1) return evalRefs(n.arguments[0], ctx, scope);
      const ret = scope.returns.get(callee.name);
      if (ret) return ret;
    }
    if (callee.type === "MemberAccess") {
      // SafeCast.toUint48(block.number)
      if (n.arguments?.length === 1 && /^toUint\d+$/.test(callee.memberName)) return evalRefs(n.arguments[0], ctx, scope);
      const c = contractName(n, ctx.parents);
      const m = c ? scope.members.get(c)?.get(callee.memberName) : undefined;
      if (m) return m;
    }
    return [];
  }
  if (n.type === "IndexAccess") {
    const name = assignTargetName(n);
    const s = name ? scope.vars.get(name) : undefined;
    return s?.refs.length ? s.refs : [];
  }
  if (n.type === "Conditional") {
    return [...evalRefs(n.trueExpression, ctx, scope), ...evalRefs(n.falseExpression, ctx, scope)];
  }
  if (n.type === "MemberAccess") {
    // this.votingDelayBlocks() style
    return [];
  }
  return [];
}

function declaredNames(stmt: Node): string[] {
  if (stmt.type !== "VariableDeclarationStatement") return [];
  return (stmt.variables ?? []).filter(Boolean).map((v: Node) => v.name).filter(Boolean);
}

function assignTargetName(lhs: Node): string | null {
  const n = unwrap(lhs);
  if (n.type === "Identifier") return n.name;
  if (n.type === "MemberAccess") return n.memberName;
  if (n.type === "IndexAccess") {
    const base = unwrap(n.base);
    if (base.type === "Identifier") return base.name;
    if (base.type === "MemberAccess") return base.memberName;
  }
  if (n.type === "TupleExpression") {
    // handled separately
    return null;
  }
  return null;
}

function recordAssign(scope: Symbols, name: string, refs: ValueRef[], at: Node, future: boolean, ctx?: FileCtx) {
  const s = scope.vars.get(name) ?? { refs: [], assigned: false };
  s.assigned = true;
  for (const r of refs) {
    s.refs.push({
      ...r,
      storedAt: at,
      storedName: name,
      storedFile: r.storedFile ?? ctx?.file,
      storedSource: r.storedSource ?? ctx?.source,
    });
  }
  scope.vars.set(name, s);
  if (future) scope.futureNames.add(name);
}

/** Collect local/state assignments into a flat symbol table, iterating to a fixpoint. */
function collectSymbols(root: Node, ctx: FileCtx, scope: Symbols) {
  // state variables with initializers
  const seeds: { name: string; expr: Node; at: Node }[] = [];
  walk(root, (n) => {
    if (n.type === "StateVariableDeclaration" && n.initialValue) {
      for (const v of n.variables ?? []) if (v?.name) seeds.push({ name: v.name, expr: n.initialValue, at: n });
    }
  });

  for (let iter = 0; iter < 6; iter++) {
    let changed = false;
    const before = JSON.stringify([...scope.vars.entries()].map(([k, v]) => [k, v.refs.length, v.refs.map((r) => r.kind)]));
    for (const s of seeds) {
      const refs = evalRefs(s.expr, ctx, scope);
      if (refs.length) {
        const cur = scope.vars.get(s.name);
        if (!cur || !cur.refs.length) recordAssign(scope, s.name, refs, s.at, refs.some((r) => r.kind === "future"), ctx);
      }
    }
    walk(root, (n) => {
      if (n.type === "VariableDeclarationStatement" && n.initialValue) {
        const names = declaredNames(n);
        if (n.variables?.length === 1 && names[0]) {
          const refs = evalRefs(n.initialValue, ctx, scope);
          if (refs.some((r) => r.kind === "delta") && normalizedByTime(n.initialValue, ctx)) scope.rateNames?.add(names[0]);
          if (refs.length && !(scope.vars.get(names[0])?.refs.length)) {
            recordAssign(scope, names[0], refs, n, refs.some((r) => r.kind === "future"), ctx);
          }
        } else if (unwrap(n.initialValue).type === "FunctionCall") {
          // (uint a, uint b) = f(); ignore
        }
      }
      if (n.type === "BinaryOperation" && typeof n.operator === "string" && n.operator.endsWith("=")) {
        const name = assignTargetName(n.left);
        if (!name) return;
        let refs: ValueRef[] = [];
        if (n.operator === "=") refs = evalRefs(n.right, ctx, scope);
        if (n.operator === "=" && name && refs.some((r) => r.kind === "delta") && normalizedByTime(n.right, ctx)) {
          scope.rateNames?.add(name);
        }
        if (n.operator === "+=") {
          const self = scope.vars.get(name);
          if (self?.refs.length) refs = self.refs.map((r) => ({ ...r, kind: "future", countExpr: n.right }));
          else refs = evalRefs(n.right, ctx, scope).map((r) => ({ ...r, kind: "future" }));
        } else if (n.operator === "-=") {
          const self = scope.vars.get(name);
          if (self?.refs.length) refs = self.refs;
        }
        if (refs.length) {
          const cur = scope.vars.get(name);
          const key = refs.map((r) => r.kind).join(",");
          const have = cur?.refs.map((r) => r.kind).join(",") ?? "";
          if (!cur || !cur.refs.length || (key.includes("future") && !have.includes("future"))) {
            recordAssign(scope, name, refs, n, refs.some((r) => r.kind === "future") || n.operator === "+=", ctx);
          }
        } else if (n.operator === "=") {
          const cur = scope.vars.get(name) ?? { refs: [], assigned: false };
          cur.assigned = true;
          scope.vars.set(name, cur);
        }
      }
      if (n.type === "FunctionDefinition" || n.type === "ModifierDefinition") {
        // parameters: mark as assigned symbols without refs
        for (const p of n.parameters ?? []) {
          if (p?.name && !scope.vars.has(p.name)) scope.vars.set(p.name, { refs: [], assigned: false });
        }
      }
    });
    // return values of internal functions
    walk(root, (n) => {
      if (n.type !== "FunctionDefinition" || !n.name) return;
      const refs: ValueRef[] = [];
      if (n.body) {
        walk(n.body, (r) => {
          if (r.type === "ReturnStatement" && r.expression) refs.push(...evalRefs(r.expression, ctx, scope));
        });
      }
      if (refs.length && !(scope.returns.get(n.name)?.length)) scope.returns.set(n.name, refs);
    });
    const after = JSON.stringify([...scope.vars.entries()].map(([k, v]) => [k, v.refs.length, v.refs.map((r) => r.kind)]));
    changed = before !== after;
    if (!changed && iter > 0) break;
  }

  // members of each contract (state vars and functions), used for this.x / Contract.x
  walk(root, (c) => {
    if (c.type !== "ContractDefinition") return;
    const m = new Map<string, ValueRef[]>();
    for (const sub of c.subNodes ?? []) {
      if (sub.type === "StateVariableDeclaration") {
        for (const v of sub.variables ?? []) {
          const s = v?.name ? scope.vars.get(v.name) : undefined;
          if (s?.refs.length) m.set(v.name, s.refs);
        }
      }
      if (sub.type === "FunctionDefinition" && sub.name) {
        const r = scope.returns.get(sub.name);
        if (r) m.set(sub.name, r);
      }
    }
    scope.members.set(c.name, m);
  });
}

function countExprForCompare(other: Node, ctx: FileCtx): Node | null {
  const o = unwrap(other);
  if (o.type === "NumberLiteral") return o;
  if (o.type === "Identifier") return o;
  if (o.type === "BinaryOperation") return o;
  if (o.type === "MemberAccess") return null;
  return o;
}

function looksLikePeriod(n: Node): boolean {
  const o = unwrap(n);
  if (o.type === "Identifier") return PERIOD_WORDS.test(o.name);
  if (o.type === "MemberAccess") return PERIOD_WORDS.test(o.memberName);
  if (o.type === "FunctionCall") {
    const c = unwrap(o.expression);
    if (c.type === "Identifier") return PERIOD_WORDS.test(c.name);
    if (c.type === "MemberAccess") return PERIOD_WORDS.test(c.memberName);
  }
  if (o.type === "BinaryOperation") return looksLikePeriod(o.left) || looksLikePeriod(o.right);
  return false;
}

function classifyNumberComparison(bn: ValueRef, other: Node, op: string, cmp: Node, ctx: FileCtx, scope: Symbols) {
  const o = unwrap(other);
  const otherRefs = evalRefs(other, ctx, scope);

  // other side: stored deadline
  if (o.type === "Identifier") {
    const s = scope.vars.get(o.name);
    if (s?.refs.some((r) => r.kind === "future")) {
      const fut = s.refs.find((r) => r.kind === "future");
      addFinding(ctx, "block-deadline-check", cmp, {
        countExpr: fut?.countExpr ?? null,
        related: [refRelated(fut), ...bn.origins].filter(Boolean) as (Node | RelatedRef)[],
        detail: o.name + " was written as a future block number.",
      });
      return;
    }
  }

  if (otherRefs.length) {
    if (otherRefs.some((r) => r.kind === "future")) {
      const fut = otherRefs.find((r) => r.kind === "future")!;
      addFinding(ctx, "block-deadline-check", cmp, { countExpr: fut.countExpr ?? null, related: [refRelated(fut), ...(!fut.storedFile || fut.storedFile === ctx.file ? fut.origins : [])].filter(Boolean) as (Node | RelatedRef)[] });
      return;
    }
    if (otherRefs.some((r) => r.kind === "delta")) {
      addFinding(ctx, "block-duration-check", cmp, { related: otherRefs.flatMap((r) => r.origins) });
      return;
    }
    addFinding(ctx, op === "==" || op === "!=" ? "same-block-guard" : "block-height-ordering", cmp, {
      related: otherRefs.flatMap((r) => r.origins),
    });
    return;
  }

  // other side arithmetic
  if (o.type === "BinaryOperation" && (o.operator === "+" || o.operator === "-")) {
    const cnt = o.operator === "+" ? o.right : o.right;
    if (ORDER_CMP.has(op)) {
      addFinding(ctx, "block-duration-check", cmp, {
        countExpr: unwrap(cnt).type === "NumberLiteral" || unwrap(cnt).type === "Identifier" ? cnt : null,
        detail: "Compared against a stored block plus or minus an offset.",
      });
    } else {
      addFinding(ctx, "same-block-guard", cmp);
    }
    return;
  }

  if (o.type === "NumberLiteral") {
    // height threshold such as block.number > 0 or a deployment height; not a duration
    addFinding(ctx, "block-height-key", cmp, { detail: "Compared with a literal block height." });
    return;
  }

  if (op === "==" || op === "!=") {
    addFinding(ctx, "same-block-guard", cmp);
    return;
  }

  if (looksLikePeriod(o)) {
    addFinding(ctx, "block-period-compare", cmp, { countExpr: countExprForCompare(o, ctx) });
    return;
  }

  // stored block such as unlockBlock, endBlock, snapshot
  const name = o.type === "Identifier" ? o.name : o.type === "MemberAccess" ? o.memberName : o.type === "IndexAccess" ? assignTargetName(o) : null;
  if (name) {
    const s = scope.vars.get(name);
    const futureName = /(deadline|expir|until|unlock|release|maturity|eta|ready|claimable|endBlock|end_block)/i.test(name);
    if (!s?.refs.length && futureName) {
      addFinding(ctx, "block-deadline-check", cmp, {
        detail: name + " looks like a deadline expressed as a block number, but its assignment was not found in the scanned sources.",
      });
      return;
    }
    addFinding(ctx, "block-height-ordering", cmp);
    return;
  }
  addFinding(ctx, "block-number-unknown", cmp);
}

function isClockCastContext(n: Node, ctx: FileCtx): boolean {
  const { parent } = parentExpr(n, ctx.parents);
  if (!parent) return false;
  if (parent.type === "FunctionCall") {
    const c = unwrap(parent.expression);
    if ((c.type === "Identifier" || c.type === "ElementaryTypeName") && /^uint(32|40|48|64)$/.test(c.name)) return true;
    if (c.type === "MemberAccess" && c.expression?.type === "Identifier" && c.expression.name === "SafeCast" && /^toUint(32|40|48|64)$/.test(c.memberName)) return true;
  }
  return false;
}

function handleBlockNumber(bn: Node, ctx: FileCtx, scope: Symbols) {
  // climb through casts and parentheses
  let cur: Node = bn;
  let { parent } = parentExpr(cur, ctx.parents);
  while (parent && isClockCastContext(cur, ctx)) {
    cur = parent;
    parent = parentExpr(cur, ctx.parents).parent;
  }
  if (cur !== bn) {
    // Narrow integer cast of block.number is a block-based clock inside clock() functions;
    // elsewhere (e.g. packing block.number into uint64/uint32 storage) fall through to normal classification.
    const fn = functionName(bn, ctx.parents);
    const outer = parent;
    if (fn && /clock/i.test(fn) && !(outer && outer.type === "BinaryOperation" && CMP.has(outer.operator))) {
      addFinding(ctx, "block-clock-cast", bn, { detail: "Inside " + fn + "()." });
      return;
    }
  }
  const ref: ValueRef = { origins: [bn], kind: "number" };
  if (!parent) return;

  if (parent.type === "BinaryOperation") {
    const op = parent.operator;
    const isLeft = unwrap(parent.left) === unwrap(cur) || parent.left === cur || containsSame(parent.left, cur);
    const other = isLeft ? parent.right : parent.left;

    if (CMP.has(op)) {
      // is the bn part of a delta expression? handled when we see the delta node itself
      classifyNumberComparison(ref, other, op, parent, ctx, scope);
      return;
    }
    if (op === "+") {
      addFinding(ctx, "block-deadline-set", parent, { countExpr: other });
      return;
    }
    if (op === "-") {
      if (isLeft) {
        const subScope = contractName(parent, ctx.parents) ?? null;
        const subVal = ctx.consts.eval(other, subScope, new Set(), evalContextFor(ctx, subScope));
        if (subVal === 1n) {
          const { parent: gp } = parentExpr(parent, ctx.parents);
          // block.number - 1 used as a previous-block snapshot/checkpoint height (not compared as a duration)
          if (gp && (gp.type === "FunctionCall" || (gp.type === "BinaryOperation" && gp.operator === "=") || gp.type === "VariableDeclarationStatement")) {
            const calleeName = gp.type === "FunctionCall"
              ? (unwrap(gp.expression).type === "Identifier" ? unwrap(gp.expression).name : unwrap(gp.expression).type === "MemberAccess" ? unwrap(gp.expression).memberName : "")
              : "";
            if (calleeName !== "blockhash") {
              addFinding(ctx, "block-height-ordering", parent, { detail: "Previous-block height (block.number - 1) used for snapshot or checkpoint lookup." });
              return;
            }
          }
        }
      }
      handleDeltaUse(parent, other, ctx, scope, [bn]);
      return;
    }
    if (op === "/" || op === "%") {
      addFinding(ctx, "block-epoch", parent, { countExpr: isLeft ? other : null });
      return;
    }
    if (op === "*") {
      addFinding(ctx, RATE_WORDS.test(snippet(ctx.source, other)) ? "per-block-accrual" : "block-number-unknown", parent);
      return;
    }
    if (op === "=" || op.endsWith("=")) {
      addFinding(ctx, "block-height-key", bn);
      return;
    }
    addFinding(ctx, "block-number-unknown", parent);
    return;
  }

  if (parent.type === "FunctionCall") {
    const callee = unwrap(parent.expression);
    const name = callee.type === "Identifier" ? callee.name : callee.type === "MemberAccess" ? callee.memberName : "";
    if (name === "blockhash") {
      addFinding(ctx, "blockhash-window", parent);
      return;
    }
    if (/^(get|getBlockHash|blockHash)$/i.test(name) && isHistory2935Call(parent, ctx.source)) {
      addFinding(ctx, "history-buffer-2935", parent);
      return;
    }
    if (/^u?int\d*$/.test(name) || /^toUint\d+$/.test(name)) {
      addFinding(ctx, "block-height-key", bn);
      return;
    }
    addFinding(ctx, "block-height-key", bn, { detail: "Passed to " + (name || "a call") + "()." });
    return;
  }

  if (parent.type === "ReturnStatement" || parent.type === "VariableDeclarationStatement") {
    addFinding(ctx, "block-height-key", bn);
    return;
  }
  if (parent.type === "EmitStatement" || parent.type === "EventDefinition") {
    addFinding(ctx, "block-height-key", bn);
    return;
  }
  if (parent.type === "IndexAccess") {
    addFinding(ctx, "block-height-key", bn);
    return;
  }
  if (parent.type === "NameValueExpression" || parent.type === "NewExpression") {
    addFinding(ctx, "block-height-key", bn);
    return;
  }
  addFinding(ctx, "block-height-key", bn);
}

function containsSame(expr: Node, target: Node): boolean {
  const u = unwrap(expr);
  if (u === target) return true;
  // casts
  if (u.type === "FunctionCall" && u.arguments?.length === 1) return unwrap(u.arguments[0]) === target;
  return false;
}


const TIME_WORDS = /(timestamp|time|^ts$|_ts$|Ts$|seconds|duration)/;

function isTimeExpr(n: Node | null | undefined): boolean {
  if (!n) return false;
  return containsNode(n, (x) => {
    if (isBlockTimestamp(x)) return true;
    if (x.type === "Identifier") return TIME_WORDS.test(x.name);
    if (x.type === "MemberAccess") return TIME_WORDS.test(x.memberName);
    return false;
  });
}

/**
 * True when a block delta is scaled by, or divided by, a span of seconds somewhere in the
 * enclosing arithmetic, e.g. (block.number - last) / (block.timestamp - lastTs). Such code
 * measures the block rate instead of assuming a fixed block time.
 */
function normalizedByTime(expr: Node, ctx: FileCtx): boolean {
  let cur = expr;
  for (let depth = 0; depth < 6; depth++) {
    const { parent } = parentExpr(cur, ctx.parents);
    if (!parent || parent.type !== "BinaryOperation") return false;
    const isLeft = containsNode(parent.left, (x) => x === cur) || parent.left === cur;
    const other = isLeft ? parent.right : parent.left;
    if ((parent.operator === "/" && isLeft) || parent.operator === "*") {
      if (isTimeExpr(other)) return true;
    }
    if (parent.operator === "=" || parent.operator.endsWith("=")) return false;
    cur = parent;
  }
  return false;
}

/** A delta stored in a variable whose initializer is normalized by time. */
function storedRateName(name: string, scope: Symbols): boolean {
  return scope.rateNames?.has(name) ?? false;
}

/** A delta expression: block.number - X (or X - block.number). Classify by how the delta is used. */
function handleDeltaUse(delta: Node, otherSide: Node, ctx: FileCtx, scope: Symbols, origins: Node[]) {
  let cur: Node = delta;
  let { parent } = parentExpr(cur, ctx.parents);
  // skip casts
  while (parent && parent.type === "FunctionCall") {
    const c = unwrap(parent.expression);
    const nm = c.type === "Identifier" ? c.name : "";
    if (/^u?int\d*$/.test(nm)) {
      cur = parent;
      parent = parentExpr(cur, ctx.parents).parent;
    } else break;
  }
  const countExpr = otherSide;
  if (!parent) {
    addFinding(ctx, "block-number-unknown", delta);
    return;
  }
  if (parent.type === "BinaryOperation") {
    const op = parent.operator;
    if (CMP.has(op)) {
      const other = containsSame(parent.left, cur) || unwrap(parent.left) === cur ? parent.right : parent.left;
      const cnt = unwrap(other);
      const cmpScope = contractName(parent, ctx.parents) ?? null;
      const cmpVal = ctx.consts.eval(cnt, cmpScope, new Set(), evalContextFor(ctx, cmpScope));
      if (cmpVal === 0n) {
        addFinding(ctx, "same-block-guard", parent, { detail: "Checks whether at least one block has elapsed (delta vs 0)." });
        return;
      }
      addFinding(ctx, "block-duration-check", parent, {
        countExpr: cnt.type === "NumberLiteral" || cnt.type === "Identifier" || cnt.type === "BinaryOperation" ? cnt : null,
      });
      return;
    }
    if (op === "*" || op === "/" || op === "+" || op === "-") {
      if (normalizedByTime(delta, ctx)) {
        addFinding(ctx, "block-height-key", delta, { detail: "Block delta scaled by elapsed seconds, which measures the block rate." });
        return;
      }
      addFinding(ctx, "per-block-accrual", parent, { detail: "Elapsed blocks feed an arithmetic expression." });
      return;
    }
    if (op === "=" || op.endsWith("=")) {
      // elapsed stored in a variable: find later comparisons of that variable
      const name = assignTargetName(parent.left);
      if (normalizedByTime(delta, ctx)) {
        addFinding(ctx, "block-height-key", delta, { detail: "Block delta scaled by elapsed seconds, which measures the block rate." });
        return;
      }
      if (name && classifyStoredDelta(name, parent, ctx, scope, origins)) return;
      addFinding(ctx, "block-number-unknown", parent, { detail: "Elapsed blocks stored in " + (name ?? "a variable") + "." });
      return;
    }
    addFinding(ctx, "block-number-unknown", parent);
    return;
  }
  if (parent.type === "VariableDeclarationStatement") {
    const names = declaredNames(parent);
    if (names[0] && classifyStoredDelta(names[0], parent, ctx, scope, origins)) return;
    addFinding(ctx, "block-number-unknown", parent, { detail: "Elapsed blocks stored in " + (names[0] ?? "a local") + "." });
    return;
  }
  if (parent.type === "FunctionCall") {
    const callee = unwrap(parent.expression);
    const name = callee.type === "Identifier" ? callee.name : callee.type === "MemberAccess" ? callee.memberName : "";
    if (name === "blockhash") return; // reported by blockhash rule on the inner expression
    addFinding(ctx, "block-number-unknown", parent, { detail: "Elapsed blocks passed to " + (name || "a call") + "()." });
    return;
  }
  if (parent.type === "ReturnStatement") {
    addFinding(ctx, "block-number-unknown", parent, { detail: "Elapsed blocks returned." });
    return;
  }
  addFinding(ctx, "block-number-unknown", parent);
}

/** If a stored elapsed-block variable is later compared or multiplied, classify that use. */
function classifyStoredDelta(name: string, at: Node, ctx: FileCtx, scope: Symbols, origins: Node[]): boolean {
  const fn = enclosing(at, ctx.parents, ["FunctionDefinition", "ModifierDefinition"]) ?? enclosing(at, ctx.parents, ["ContractDefinition"]);
  if (!fn) return false;
  let classified = false;
  walk(fn, (n) => {
    if (n.type !== "Identifier" || n.name !== name || n === at) return;
    const { parent } = parentExpr(n, ctx.parents);
    if (!parent || parent === at) return;
    if (parent.type === "BinaryOperation" && (parent.left === n || parent.right === n || unwrap(parent.left) === n || unwrap(parent.right) === n)) {
      const other = unwrap(parent.left) === n || parent.left === n ? parent.right : parent.left;
      if (other && containsNode(other, (x) => x.type === "Identifier" && x.name === name)) return;
      if (CMP.has(parent.operator)) {
        const cnt = unwrap(other);
        const cmpScope = contractName(parent, ctx.parents) ?? null;
        const cmpVal = ctx.consts.eval(cnt, cmpScope, new Set(), evalContextFor(ctx, cmpScope));
        if (cmpVal === 0n) {
          addFinding(ctx, "same-block-guard", parent, {
            related: [at, ...origins],
            detail: name + " compared against 0 checks whether a new block has arrived.",
          });
        } else {
          addFinding(ctx, "block-duration-check", parent, {
            countExpr: cnt.type === "NumberLiteral" || cnt.type === "Identifier" ? cnt : null,
            related: [at, ...origins],
            detail: name + " holds block.number minus an earlier block.",
          });
        }
        classified = true;
      } else if (parent.operator === "*" || parent.operator === "/") {
        if (storedRateName(name, scope) || isTimeExpr(other)) return;
        addFinding(ctx, "per-block-accrual", parent, { related: [at, ...origins], detail: name + " holds elapsed blocks." });
        classified = true;
      }
    }
  });
  return classified;
}

/** Identifier uses that carry block references (aliases, stored deadlines, deltas). */
function handleAlias(id: Node, ctx: FileCtx, scope: Symbols) {
  const s = scope.vars.get(id.name);
  if (!s || !s.refs.length) return;
  const p0 = ctx.parents.get(id);
  // skip the declaration / assignment target occurrences
  if (p0?.type === "VariableDeclaration") return;
  if (p0?.type === "MemberAccess" && p0.expression !== id) return; // property name
  const { parent } = parentExpr(id, ctx.parents);
  if (!parent) return;
  if (parent.type === "BinaryOperation" && (parent.operator === "=" || parent.operator.endsWith("=")) && (parent.left === id || unwrap(parent.left) === id || assignTargetName(parent.left) === id.name && parent.left !== id && unwrap(parent.left).type !== "Identifier" ? false : parent.left === id)) {
    return; // assignment target
  }
  if (parent.type === "BinaryOperation" && parent.operator === "=" && assignTargetName(parent.left) === id.name && containsNode(parent.left, (x) => x === id)) return;

  const kinds = new Set(s.refs.map((r) => r.kind));

  if (parent.type === "BinaryOperation") {
    const op = parent.operator;
    const isLeft = parent.left === id || unwrap(parent.left) === id;
    const other = isLeft ? parent.right : parent.left;
    if (CMP.has(op)) {
      if (kinds.has("delta")) {
        const cnt = unwrap(other);
        const cmpScope = contractName(parent, ctx.parents) ?? null;
        const cmpVal = ctx.consts.eval(cnt, cmpScope, new Set(), evalContextFor(ctx, cmpScope));
        if (cmpVal === 0n) {
          addFinding(ctx, "same-block-guard", parent, {
            related: refsRelated(s.refs),
            detail: id.name + " compared against 0 checks whether a new block has arrived.",
          });
          return;
        }
        addFinding(ctx, "block-duration-check", parent, {
          countExpr: cnt.type === "NumberLiteral" || cnt.type === "Identifier" ? cnt : null,
          related: refsRelated(s.refs),
          detail: id.name + " holds elapsed blocks.",
        });
        return;
      }
      if (kinds.has("future")) {
        // deadline alias compared to something
        if (containsNode(other, isBlockNumber) || evalRefs(other, ctx, scope).length) return; // handled from the block.number side
        const fut = s.refs.find((r) => r.kind === "future");
        addFinding(ctx, "block-deadline-check", parent, { countExpr: fut?.countExpr ?? null, related: [refRelated(fut)].filter(Boolean) as RelatedRef[] });
        return;
      }
      if (kinds.has("number")) {
        // stored block compared with something
        const o = unwrap(other);
        if (containsNode(other, isBlockNumber)) return; // handled from block.number
        const otherRefs = evalRefs(other, ctx, scope);
        if (otherRefs.length) {
          addFinding(ctx, op === "==" || op === "!=" ? "same-block-guard" : "block-height-ordering", parent);
          return;
        }
        if (o.type === "BinaryOperation" && o.operator === "+" && ORDER_CMP.has(op)) {
          addFinding(ctx, "block-duration-check", parent, {
            countExpr: o.right,
            related: refsRelated(s.refs),
            detail: id.name + " holds a stored block number.",
          });
          return;
        }
        return; // comparisons of stored blocks are reported via block.number side or are ordering
      }
      return;
    }
    if (op === "-" ) {
      if (kinds.has("number")) {
        // alias - X : delta
        handleDeltaUse(parent, other, ctx, scope, s.refs.flatMap((r) => r.origins));
      }
      return;
    }
    if (op === "+") {
      if (kinds.has("number") && !(parent.left === id && containsNode(parent.right, isBlockNumber))) {
        // alias + N stored somewhere: a deadline; report at the assignment if the parent is assignment
        const { parent: gp } = parentExpr(parent, ctx.parents);
        if (gp && ((gp.type === "BinaryOperation" && gp.operator === "=") || gp.type === "VariableDeclarationStatement" || gp.type === "StateVariableDeclaration")) {
          addFinding(ctx, "block-deadline-set", parent, { countExpr: other, related: s.refs.map((r) => r.storedAt).filter(Boolean) as Node[] });
        }
      }
      return;
    }
    if ((op === "*" || op === "/") && kinds.has("delta")) {
      if (storedRateName(id.name, scope) || isTimeExpr(other)) return;
      addFinding(ctx, "per-block-accrual", parent, { related: s.refs.map((r) => r.storedAt).filter(Boolean) as Node[] });
      return;
    }
    if ((op === "/" || op === "%") && kinds.has("number")) {
      addFinding(ctx, "block-epoch", parent, { countExpr: isLeft ? other : null });
      return;
    }
    return;
  }

  if (parent.type === "FunctionCall") {
    const callee = unwrap(parent.expression);
    const name = callee.type === "Identifier" ? callee.name : callee.type === "MemberAccess" ? callee.memberName : "";
    if (name === "blockhash" && kinds.has("number")) {
      addFinding(ctx, "blockhash-window", parent);
    }
  }
}

function checkGovernance(c: Node, ctx: FileCtx) {
  if (c.type !== "ContractDefinition" || c.kind === "interface" || c.kind === "library") return;
  const directBases: string[] = (c.baseContracts ?? []).map((b: Node) => b.baseName?.namePath ?? "");
  const ancestors = ctx.crossFile?.ancestorsByContract.get(c.name) ?? directBases;
  const allBases = [...new Set([...directBases, ...ancestors])];
  const govBases = allBases.filter((b) => GOV_BASE.test(b));
  if (!govBases.length) return;

  for (const sub of c.subNodes ?? []) {
    if (sub.type === "FunctionDefinition" && sub.name === "clock") {
      // if clock returns timestamp, fine; if it returns block.number, the cast rule reports it
      return;
    }
  }

  // If an inherited base contract overrides clock() using block.timestamp, this contract is safe.
  if (ctx.crossFile) {
    for (const base of ancestors) {
      const metas = ctx.crossFile.contracts.get(base) ?? [];
      if (metas.some((m) => m.hasClockOverride && m.clockUsesTimestamp)) return;
    }
  }

  addFinding(ctx, "governor-block-clock", c, {
    detail: c.name + " inherits " + govBases.join(", ") + " and does not override clock().",
    snippetNode: c,
  });
}

function checkCalls(root: Node, ctx: FileCtx) {
  walk(root, (n) => {
    if (n.type === "FunctionCall") {
      const callee = unwrap(n.expression);
      if (callee.type === "Identifier" && callee.name === "blockhash") {
        addFinding(ctx, "blockhash-window", n);
      }
      if (callee.type === "MemberAccess" && callee.memberName === "observe") {
        addFinding(ctx, "twap-observation-window", n);
      }
      if (isHistory2935Call(n, ctx.source)) {
        addFinding(ctx, "history-buffer-2935", n);
      }
    }
    if (n.type === "ContractDefinition") checkGovernance(n, ctx);
    if (n.type === "InlineAssemblyStatement") {
      walk(n, (a) => {
        if (a.type === "AssemblyCall" && a.functionName === "number") addFinding(ctx, "assembly-block-number", a);
      });
    }
  });
}

/** A stored block incremented with += is moved into the future, the same as writing block.number + N. */
function checkIncrementedDeadlines(root: Node, ctx: FileCtx) {
  walk(root, (n) => {
    if (n.type !== "BinaryOperation" || n.operator !== "+=") return;
    const name = assignTargetName(n.left);
    if (!name) return;
    const sym = ctx.syms.vars.get(name);
    if (!sym?.refs.some((r) => r.kind === "number" || r.kind === "future")) return;
    // Only a plain block count moves a deadline forward; adding an amount or elapsed blocks does not.
    const added = evalRefs(n.right, ctx, ctx.syms);
    if (added.length) return;
    const rhs = unwrap(n.right);
    const incScope = contractName(n, ctx.parents) ?? null;
    if (!(rhs.type === "NumberLiteral" || ctx.consts.eval(rhs, incScope, new Set(), evalContextFor(ctx, incScope)) !== null || looksLikePeriod(rhs))) return;
    addFinding(ctx, "block-deadline-set", n, {
      countExpr: n.right,
      related: refsRelated(sym.refs),
      detail: name + " holds a stored block number and is moved forward by a block count.",
    });
  });
}

export interface SolidityScan {
  findings: Finding[];
  problem?: ParseProblem;
}

export function scanSolidity(
  source: string,
  file: string,
  sharedConsts?: ConstResolver,
  sharedSyms?: Symbols,
  crossFile?: CrossFileContext,
  parsedRoot?: Node,
): SolidityScan {
  let root: Node;
  if (parsedRoot) {
    root = parsedRoot;
  } else {
    try {
      root = parser.parse(source, { loc: true, range: true, tolerant: true, comments: true }) as unknown as Node;
    } catch (e: any) {
      const msg = e?.errors?.[0]?.message ?? e?.message ?? String(e);
      return { findings: [], problem: { file, message: msg } };
    }
  }
  const baseSyms = sharedSyms ?? (crossFile?.inheritedSyms ? cloneSymbols(crossFile.inheritedSyms) : emptySyms());
  const ctx: FileCtx = {
    file,
    source,
    consts: sharedConsts ?? new ConstResolver(),
    findings: [],
    parents: buildParentsCache(root),
    syms: baseSyms,
    crossFile,
    disabledLines: new Set(),
    disabledRulesByLine: new Map(),
    fileDisabled: false,
  };
  collectSuppressions(root, source, ctx);
  if (!sharedConsts) collectConstants(root, ctx.consts, file);
  if (!sharedSyms) collectSymbols(root, ctx, ctx.syms);

  const reportedDeltaOrigins = new Set<Node>();
  walk(root, (n) => {
    if (isBlockNumber(n)) {
      // if this block.number is the left side of a subtraction, handleBlockNumber handles delta
      handleBlockNumber(n, ctx, ctx.syms);
      reportedDeltaOrigins.add(n);
    }
  });
  walk(root, (n) => {
    if (n.type === "Identifier") handleAlias(n, ctx, ctx.syms);
  });
  checkCalls(root, ctx);
  checkIncrementedDeadlines(root, ctx);
  const errs = (root as any).errors;
  if (Array.isArray(errs) && errs.length) {
    const e = errs[0];
    return { findings: ctx.findings, problem: { file, message: String(e?.message ?? e) } };
  }
  return { findings: ctx.findings };
}

export function collectConstants(root: Node, consts: ConstResolver, file?: string) {
  walk(root, (n) => {
    if (n.type === "FileLevelConstant") {
      consts.add({ name: n.name, expr: n.initialValue ?? null, scope: null, immutable: false, file });
    }
    if (n.type === "StateVariableDeclaration") {
      const scope = contractName(n, buildParentsCache(root)) ?? null;
      for (const v of n.variables ?? []) {
        if (!v?.name) continue;
        if (v.isDeclaredConst || v.isImmutable) {
          consts.add({ name: v.name, expr: n.initialValue ?? null, scope, immutable: !!v.isImmutable, file });
        }
      }
    }
  });
}

export function collectContractMeta(root: Node, file: string): ContractMeta[] {
  const out: ContractMeta[] = [];
  walk(root, (n) => {
    if (n.type !== "ContractDefinition") return;
    const bases: string[] = (n.baseContracts ?? []).map((b: Node) => b.baseName?.namePath ?? "").filter(Boolean);
    let hasClockOverride = false;
    let clockUsesTimestamp = false;
    const stateVarNames = new Set<string>();
    for (const sub of n.subNodes ?? []) {
      if (sub.type === "StateVariableDeclaration") {
        for (const v of sub.variables ?? []) {
          if (v?.name) stateVarNames.add(v.name);
        }
      }
      if (sub.type === "FunctionDefinition" && sub.name === "clock" && sub.body) {
        hasClockOverride = true;
        if (containsNode(sub.body, isBlockTimestamp) && !containsNode(sub.body, isBlockNumber)) {
          clockUsesTimestamp = true;
        }
      }
    }
    out.push({
      name: n.name,
      file,
      kind: n.kind ?? "contract",
      bases,
      hasClockOverride,
      clockUsesTimestamp,
      stateVarNames,
    });
  });
  return out;
}

export function collectFileSymbols(
  root: Node,
  file: string,
  source: string,
  consts: ConstResolver,
  seedSyms?: Symbols,
  crossFile?: CrossFileContext,
): Symbols {
  const syms = seedSyms ? cloneSymbols(seedSyms) : emptySyms();
  const ctx: FileCtx = {
    file,
    source,
    consts,
    findings: [],
    parents: buildParentsCache(root),
    syms,
    crossFile,
    disabledLines: new Set(),
    disabledRulesByLine: new Map(),
    fileDisabled: false,
  };
  collectSymbols(root, ctx, syms);
  return syms;
}

const parentCache = new WeakMap<Node, Map<Node, Node>>();
function buildParentsCache(root: Node): Map<Node, Node> {
  let p = parentCache.get(root);
  if (!p) {
    p = buildParents(root);
    parentCache.set(root, p);
  }
  return p;
}

export { emptySyms, Symbols };
