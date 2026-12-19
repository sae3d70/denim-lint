import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, relative, resolve } from "node:path";
import parser from "@solidity-parser/parser";
import { Node, walk } from "./ast.js";
import { ConstResolver } from "./constants.js";
import {
  FoundryConfig,
  Remapping,
  findFoundryConfig,
  loadFoundryConfig,
  resolveImportPath,
  toPosix,
} from "./foundry.js";
import { Finding, ParseProblem, ScanResult, SEVERITY_ORDER, Severity } from "./model.js";
import { OFFCHAIN_EXTENSIONS, scanOffchain } from "./offchain.js";
import {
  ContractMeta,
  CrossFileContext,
  Symbols,
  collectConstants,
  collectContractMeta,
  collectFileSymbols,
  emptySyms,
  scanSolidity,
} from "./solidity.js";

const IGNORED_DIRS = new Set([
  "node_modules", ".git", "out", "cache", "artifacts", "dist", "build", "coverage", "typechain", "typechain-types", ".next", "cache_forge", "broadcast",
]);

export interface ScanOptions {
  offchain?: boolean;
  includeDependencies?: boolean;
  /** Auto-detect foundry.toml and scan its configured src directory (default: true). */
  foundryAuto?: boolean;
  /** Optional Foundry config for import resolution in scanSources. */
  foundry?: FoundryConfig | null;
  /** Extra remappings for import resolution. */
  remappings?: Remapping[];
  /** Base directory for resolving relative on-disk imports. */
  baseDir?: string;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function listFiles(paths: string[], opts: ScanOptions = {}): string[] {
  const out: string[] = [];

  const visit = (p: string, skipDirs: Set<string>, foundrySkipAbs: Set<string>, isRoot = true) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      if (!isRoot) return; // skip broken symlinks inside traversed directories
      throw new Error("Path not found: " + p);
    }
    if (st.isDirectory()) {
      if (foundrySkipAbs.has(resolve(p))) return;
      for (const entry of readdirSync(p).sort()) {
        if (skipDirs.has(entry)) continue;
        const child = join(p, entry);
        if (!opts.includeDependencies && entry === "lib" && isDir(child)) continue;
        if (foundrySkipAbs.has(resolve(child))) continue;
        visit(child, skipDirs, foundrySkipAbs, false);
      }
      return;
    }
    const ext = extname(p).toLowerCase();
    if (ext === ".sol" || (opts.offchain !== false && OFFCHAIN_EXTENSIONS.has(ext))) out.push(p);
  };

  for (const rawPath of paths) {
    const abs = resolve(rawPath);
    if (isDir(abs) && opts.foundryAuto !== false) {
      const cfg = loadFoundryConfig(abs);
      if (cfg) {
        const skipAbs = new Set<string>([resolve(cfg.root, cfg.out), resolve(cfg.root, cfg.cachePath)]);
        if (!opts.includeDependencies) {
          for (const lib of cfg.libs) skipAbs.add(resolve(cfg.root, lib));
        }
        const srcDir = resolve(cfg.root, cfg.src);
        if (isDir(srcDir)) {
          visit(srcDir, IGNORED_DIRS, skipAbs);
          continue;
        }
        visit(abs, IGNORED_DIRS, skipAbs);
        continue;
      }
    }
    visit(abs, IGNORED_DIRS, new Set());
  }
  return [...new Set(out)];
}

interface ParsedSol {
  path: string;
  content: string;
  root: Node | null;
  isDependency: boolean;
  imports: string[];
  contracts: ContractMeta[];
}

function extractImports(root: Node): string[] {
  const out: string[] = [];
  walk(root, (n) => {
    if (n.type === "ImportDirective" && typeof n.path === "string") out.push(n.path);
  });
  return out;
}

function normalizeKey(p: string): string {
  const norm = toPosix(normalize(p));
  return norm.startsWith("./") ? norm.slice(2) : norm;
}

function collectTransitiveImports(start: string, directImports: Map<string, string[]>): Set<string> {
  const visited = new Set<string>();
  const stack = [...(directImports.get(start) ?? [])];
  while (stack.length) {
    const cur = stack.pop()!;
    if (visited.has(cur) || cur === start) continue;
    visited.add(cur);
    for (const next of directImports.get(cur) ?? []) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  return visited;
}

function computeAncestors(
  contractName: string,
  file: string,
  importedFiles: Set<string>,
  contractsByName: Map<string, ContractMeta[]>,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>([contractName]);

  const pickMeta = (name: string, scopeFile: string, scopeImports: Set<string>): ContractMeta | null => {
    const list = contractsByName.get(name);
    if (!list?.length) return null;
    const inSame = list.find((m) => m.file === scopeFile);
    if (inSame) return inSame;
    const inImp = list.filter((m) => scopeImports.has(m.file));
    if (inImp.length === 1) return inImp[0];
    if (list.length === 1) return list[0];
    return inImp[0] ?? null;
  };

  const visit = (name: string) => {
    const meta = pickMeta(name, file, importedFiles);
    if (!meta) return;
    for (const base of meta.bases) {
      if (seen.has(base)) continue;
      seen.add(base);
      result.push(base);
      visit(base);
    }
  };

  visit(contractName);
  return result;
}

function mergeInheritedSymbols(
  ancestors: string[],
  file: string,
  importedFiles: Set<string>,
  contractsByName: Map<string, ContractMeta[]>,
  fileSyms: Map<string, Symbols>,
): Symbols {
  const merged = emptySyms();

  for (const baseName of ancestors) {
    const list = contractsByName.get(baseName) ?? [];
    const meta =
      list.find((m) => m.file === file) ??
      list.find((m) => importedFiles.has(m.file)) ??
      (list.length === 1 ? list[0] : undefined);
    if (!meta) continue;
    const baseSym = fileSyms.get(meta.file);
    if (!baseSym) continue;

    // Copy state variable refs & function return refs defined on the base contract
    const contractMembers = baseSym.members.get(meta.name);
    if (contractMembers) {
      for (const [memberName, refs] of contractMembers) {
        if (meta.stateVarNames.has(memberName)) {
          const existing = merged.vars.get(memberName) ?? { refs: [], assigned: true };
          for (const r of refs) existing.refs.push(r);
          merged.vars.set(memberName, existing);
          if (baseSym.futureNames.has(memberName) || refs.some((r) => r.kind === "future")) {
            merged.futureNames.add(memberName);
          }
          if (baseSym.rateNames?.has(memberName)) merged.rateNames?.add(memberName);
        } else {
          // Internal/public function returning a block reference
          const existing = merged.returns.get(memberName) ?? [];
          for (const r of refs) existing.push(r);
          merged.returns.set(memberName, existing);
        }
      }
    }

    // Also include state variables assigned inside base methods even if not initialized at declaration
    for (const varName of meta.stateVarNames) {
      const sym = baseSym.vars.get(varName);
      if (!sym?.refs.length) continue;
      if (!merged.vars.has(varName)) {
        merged.vars.set(varName, { refs: [...sym.refs], assigned: sym.assigned });
        if (baseSym.futureNames.has(varName) || sym.refs.some((r) => r.kind === "future")) {
          merged.futureNames.add(varName);
        }
        if (baseSym.rateNames?.has(varName)) merged.rateNames?.add(varName);
      }
    }
  }

  return merged;
}

export function scanSources(files: { path: string; content: string }[], opts: ScanOptions = {}): ScanResult {
  const findings: Finding[] = [];
  const parseProblems: ParseProblem[] = [];
  const filesScanned: string[] = [];
  const consts = new ConstResolver();

  const solMap = new Map<string, ParsedSol>();
  const knownFiles = new Map<string, string>();
  const queue: { path: string; content: string; isDependency: boolean }[] = [];

  for (const f of files) {
    if (f.path.toLowerCase().endsWith(".sol")) {
      queue.push({ path: f.path, content: f.content, isDependency: false });
      knownFiles.set(normalizeKey(f.path), f.path);
    }
  }

  const baseDir = opts.baseDir;
  const allowDisk = !!baseDir;
  const directImports = new Map<string, string[]>();

  // Pass 1: Parse Solidity files and follow imports (loading external imported deps on-demand if on disk)
  const MAX_DEP_FILES = 250;
  let depCount = 0;

  while (queue.length) {
    const item = queue.shift()!;
    if (solMap.has(item.path)) continue;

    let root: Node | null = null;
    try {
      root = parser.parse(item.content, { loc: true, range: true, tolerant: true, comments: true }) as unknown as Node;
    } catch {
      root = null;
    }

    const rawImports = root ? extractImports(root) : [];
    const contracts = root ? collectContractMeta(root, item.path) : [];
    const parsed: ParsedSol = {
      path: item.path,
      content: item.content,
      root,
      isDependency: item.isDependency,
      imports: [],
      contracts,
    };
    solMap.set(item.path, parsed);
    if (root) collectConstants(root, consts, item.path);

    const resolvedList: string[] = [];
    for (const imp of rawImports) {
      const resolved = resolveImportPath(imp, item.path, {
        knownFiles,
        foundry: opts.foundry,
        remappings: opts.remappings,
        baseDir,
        allowDisk,
      });
      if (!resolved) continue;

      if (solMap.has(resolved) || knownFiles.has(normalizeKey(resolved))) {
        const canonical = knownFiles.get(normalizeKey(resolved)) ?? resolved;
        resolvedList.push(canonical);
      } else if (allowDisk && depCount < MAX_DEP_FILES && existsSync(resolved)) {
        try {
          const depContent = readFileSync(resolved, "utf8");
          const relPath = baseDir ? toPosix(relative(baseDir, resolved)) || resolved : resolved;
          depCount++;
          knownFiles.set(normalizeKey(relPath), relPath);
          knownFiles.set(normalizeKey(resolved), relPath);
          resolvedList.push(relPath);
          queue.push({ path: relPath, content: depContent, isDependency: true });
        } catch {
          // unreadable dependency; skip
        }
      }
    }
    parsed.imports = [...new Set(resolvedList)];
    directImports.set(item.path, parsed.imports);
  }

  // Pass 2: Build contract index, transitive import sets, and inheritance maps
  const contractsByName = new Map<string, ContractMeta[]>();
  for (const p of solMap.values()) {
    for (const c of p.contracts) {
      const list = contractsByName.get(c.name) ?? [];
      list.push(c);
      contractsByName.set(c.name, list);
    }
  }

  const transitiveImportsByFile = new Map<string, Set<string>>();
  const ancestorsByFile = new Map<string, Map<string, string[]>>();
  for (const p of solMap.values()) {
    const impSet = collectTransitiveImports(p.path, directImports);
    transitiveImportsByFile.set(p.path, impSet);
    const ancMap = new Map<string, string[]>();
    for (const c of p.contracts) {
      ancMap.set(c.name, computeAncestors(c.name, p.path, impSet, contractsByName));
    }
    ancestorsByFile.set(p.path, ancMap);
  }

  // Pass 3: Collect per-file symbols (round 0 for files referencing block.number, round 1 for derived contracts)
  const fileSyms = new Map<string, Symbols>();
  for (const p of solMap.values()) {
    if (!p.root || !p.content.includes("block.number")) continue;
    const impSet = transitiveImportsByFile.get(p.path) ?? new Set<string>();
    const ancMap = ancestorsByFile.get(p.path) ?? new Map<string, string[]>();
    const cf: CrossFileContext = {
      importedFiles: impSet,
      ancestorsByContract: ancMap,
      contracts: contractsByName,
    };
    fileSyms.set(p.path, collectFileSymbols(p.root, p.path, p.content, consts, undefined, cf));
  }
  // Propagate inherited symbols into contracts whose ancestors have block.number refs
  for (const p of solMap.values()) {
    if (!p.root) continue;
    const impSet = transitiveImportsByFile.get(p.path) ?? new Set<string>();
    const ancMap = ancestorsByFile.get(p.path) ?? new Map<string, string[]>();
    const allAncestors = [...new Set([...ancMap.values()].flat())];
    if (!allAncestors.length) continue;
    const inherited = mergeInheritedSymbols(allAncestors, p.path, impSet, contractsByName, fileSyms);
    if (!inherited.vars.size && !inherited.returns.size) continue;
    const cf: CrossFileContext = {
      importedFiles: impSet,
      ancestorsByContract: ancMap,
      contracts: contractsByName,
      inheritedSyms: inherited,
    };
    fileSyms.set(p.path, collectFileSymbols(p.root, p.path, p.content, consts, inherited, cf));
  }

  // Pass 4: Analyze target files (dependencies are never reported unless they were in the input files list)
  for (const f of files) {
    const ext = extname(f.path).toLowerCase();
    if (ext === ".sol") {
      filesScanned.push(f.path);
      const parsed = solMap.get(f.path);
      const impSet = transitiveImportsByFile.get(f.path) ?? new Set<string>();
      const ancMap = ancestorsByFile.get(f.path) ?? new Map<string, string[]>();
      const crossFile: CrossFileContext = {
        importedFiles: impSet,
        ancestorsByContract: ancMap,
        contracts: contractsByName,
      };
      const preSyms = fileSyms.get(f.path) ?? emptySyms();
      const r = scanSolidity(f.content, f.path, consts, preSyms, crossFile, parsed?.root ?? undefined);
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
  let foundry = opts.foundry;
  if (foundry === undefined) {
    for (const p of paths) {
      foundry = findFoundryConfig(p);
      if (foundry) break;
    }
  }
  return scanSources(
    files.map((p) => ({ path: toPosix(relative(cwd, p) || p), content: readFileSync(p, "utf8") })),
    { ...opts, foundry, baseDir: opts.baseDir ?? cwd },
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
