import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import parser from "@solidity-parser/parser";
import { Node } from "./ast.js";
import { ConstResolver } from "./constants.js";
import { Finding, ParseProblem, ScanResult, SEVERITY_ORDER, Severity } from "./model.js";
import { OFFCHAIN_EXTENSIONS, scanOffchain } from "./offchain.js";
import { collectConstants, emptySyms, scanSolidity } from "./solidity.js";

const IGNORED_DIRS = new Set([
  "node_modules", ".git", "out", "cache", "artifacts", "dist", "build", "coverage", "typechain", "typechain-types", ".next", "cache_forge", "broadcast",
]);

export interface ScanOptions {
  offchain?: boolean;
  includeDependencies?: boolean;
}

export function listFiles(paths: string[], opts: ScanOptions = {}): string[] {
  const out: string[] = [];
  const visit = (p: string) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      throw new Error("Path not found: " + p);
    }
    if (st.isDirectory()) {
      for (const entry of readdirSync(p).sort()) {
        if (IGNORED_DIRS.has(entry)) continue;
        if (!opts.includeDependencies && entry === "lib" && statSync(join(p, entry)).isDirectory()) continue;
        visit(join(p, entry));
      }
      return;
    }
    const ext = extname(p).toLowerCase();
    if (ext === ".sol" || (opts.offchain !== false && OFFCHAIN_EXTENSIONS.has(ext))) out.push(p);
  };
  for (const p of paths) visit(resolve(p));
  return [...new Set(out)];
}

export function scanSources(files: { path: string; content: string }[], opts: ScanOptions = {}): ScanResult {
  const findings: Finding[] = [];
  const parseProblems: ParseProblem[] = [];
  const filesScanned: string[] = [];
  const consts = new ConstResolver();
  const solFiles = files.filter((f) => f.path.toLowerCase().endsWith(".sol"));

  // Pass 1: constants across all Solidity files so imported constants resolve.
  for (const f of solFiles) {
    try {
      const root = parser.parse(f.content, { loc: true, range: true, tolerant: true }) as unknown as Node;
      collectConstants(root, consts);
    } catch {
      // reported in pass 2
    }
  }
  // Pass 2: analyze. Symbol tables are per file in v1.
  for (const f of files) {
    const ext = extname(f.path).toLowerCase();
    if (ext === ".sol") {
      filesScanned.push(f.path);
      const r = scanSolidity(f.content, f.path, consts);
      if (r.problem) parseProblems.push(r.problem);
      findings.push(...r.findings);
    } else if (opts.offchain !== false && OFFCHAIN_EXTENSIONS.has(ext)) {
      filesScanned.push(f.path);
      findings.push(...scanOffchain(f.content, f.path, ext));
    }
  }
  return { findings: sortFindings(findings), filesScanned, parseProblems };
}

export function scanPaths(paths: string[], opts: ScanOptions = {}): ScanResult {
  const files = listFiles(paths, opts);
  const cwd = process.cwd();
  return scanSources(
    files.map((p) => ({ path: relative(cwd, p) || p, content: readFileSync(p, "utf8") })),
    opts,
  );
}

export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.column - b.column ||
      SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity],
  );
}

export function filterSeverity(findings: Finding[], min: Severity): Finding[] {
  return findings.filter((f) => SEVERITY_ORDER[f.severity] >= SEVERITY_ORDER[min]);
}
