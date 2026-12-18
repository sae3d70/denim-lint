// Minimal helpers over the @solidity-parser/parser AST.

export interface Loc {
  start: { line: number; column: number };
  end: { line: number; column: number };
}

export interface Node {
  type: string;
  range?: [number, number];
  loc?: Loc;
  [key: string]: any;
}

const SKIP_KEYS = new Set(["loc", "range", "comments", "type"]);

/** Direct child nodes of an AST node, in source order is not guaranteed. */
export function childrenOf(node: Node): Node[] {
  const out: Node[] = [];
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const v = node[key];
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item && typeof item === "object" && typeof item.type === "string") out.push(item);
        else if (Array.isArray(item)) {
          for (const sub of item) if (sub && typeof sub === "object" && typeof sub.type === "string") out.push(sub);
        }
      }
    } else if (v && typeof v === "object" && typeof v.type === "string") {
      out.push(v);
    }
  }
  return out;
}

export function walk(node: Node, fn: (n: Node, parent: Node | null) => void, parent: Node | null = null): void {
  fn(node, parent);
  for (const c of childrenOf(node)) walk(c, fn, node);
}

export function buildParents(root: Node): Map<Node, Node> {
  const parents = new Map<Node, Node>();
  walk(root, (n, p) => {
    if (p) parents.set(n, p);
  });
  return parents;
}

export function isBlockNumber(n: Node | null | undefined): boolean {
  return (
    !!n &&
    n.type === "MemberAccess" &&
    n.memberName === "number" &&
    n.expression?.type === "Identifier" &&
    n.expression.name === "block"
  );
}

export function isBlockTimestamp(n: Node | null | undefined): boolean {
  return (
    !!n &&
    n.type === "MemberAccess" &&
    n.memberName === "timestamp" &&
    n.expression?.type === "Identifier" &&
    n.expression.name === "block"
  );
}

/** Strip single-component, non-array tuples (parentheses). */
export function unwrap(n: Node): Node {
  let cur = n;
  while (cur && cur.type === "TupleExpression" && !cur.isArray && cur.components?.length === 1 && cur.components[0]) {
    cur = cur.components[0];
  }
  return cur;
}

/** Parent of n, skipping parentheses. */
export function parentExpr(n: Node, parents: Map<Node, Node>): { parent: Node | null; child: Node } {
  let child = n;
  let parent = parents.get(child) ?? null;
  while (parent && parent.type === "TupleExpression" && !parent.isArray) {
    child = parent;
    parent = parents.get(child) ?? null;
  }
  return { parent, child };
}

export function containsNode(root: Node, pred: (n: Node) => boolean): boolean {
  let found = false;
  walk(root, (n) => {
    if (!found && pred(n)) found = true;
  });
  return found;
}

export function snippet(source: string, n: Node, max = 120): string {
  if (!n.range) return "";
  const text = source.slice(n.range[0], n.range[1] + 1).replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

export function lineOf(n: Node): number {
  return n.loc?.start.line ?? 1;
}

export function columnOf(n: Node): number {
  return (n.loc?.start.column ?? 0) + 1;
}

/** Innermost enclosing node of one of the given types. */
export function enclosing(n: Node, parents: Map<Node, Node>, types: string[]): Node | null {
  let cur: Node | undefined = n;
  while (cur) {
    if (types.includes(cur.type)) return cur;
    cur = parents.get(cur);
  }
  return null;
}
