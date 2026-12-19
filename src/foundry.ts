import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";

export interface Remapping {
  prefix: string;
  target: string;
  context?: string;
}

export interface FoundryConfig {
  root: string;
  src: string;
  libs: string[];
  out: string;
  cachePath: string;
  remappings: Remapping[];
}

function stripTomlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === "\"") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "#") return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlString(raw: string): string | null {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return null;
}

function parseTomlStringArray(raw: string): string[] {
  const out: string[] = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    out.push(m[1] !== undefined ? m[1] : m[2]);
  }
  return out;
}

export function parseRemappingLine(line: string): Remapping | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const eq = trimmed.indexOf("=");
  if (eq <= 0) return null;
  const left = trimmed.slice(0, eq).trim();
  const target = trimmed.slice(eq + 1).trim();
  if (!target) return null;
  const colon = left.indexOf(":");
  if (colon > 0) {
    return {
      context: left.slice(0, colon).trim(),
      prefix: left.slice(colon + 1).trim(),
      target,
    };
  }
  return { prefix: left, target };
}

export function parseRemappingsTxt(content: string): Remapping[] {
  const out: Remapping[] = [];
  for (const line of content.split(/\r?\n/)) {
    const r = parseRemappingLine(line);
    if (r) out.push(r);
  }
  return out;
}

export function parseFoundryToml(content: string): Partial<Omit<FoundryConfig, "root">> {
  const result: Partial<Omit<FoundryConfig, "root">> = {};
  const lines = content.split(/\r?\n/);
  let section = "";
  let i = 0;

  while (i < lines.length) {
    const clean = stripTomlComment(lines[i]).trim();
    i++;
    if (!clean) continue;

    const sec = clean.match(/^\[([^\]]+)\]$/);
    if (sec) {
      section = sec[1].trim();
      continue;
    }

    // Only read top-level keys or [profile.default]
    if (section !== "" && section !== "profile.default") continue;

    const eq = clean.indexOf("=");
    if (eq <= 0) continue;
    const key = clean.slice(0, eq).trim();
    let val = clean.slice(eq + 1).trim();

    if (val.startsWith("[") && !val.includes("]")) {
      while (i < lines.length && !val.includes("]")) {
        val += " " + stripTomlComment(lines[i]).trim();
        i++;
      }
    }

    if (key === "src") {
      const s = parseTomlString(val);
      if (s) result.src = s;
    } else if (key === "out") {
      const s = parseTomlString(val);
      if (s) result.out = s;
    } else if (key === "cache_path") {
      const s = parseTomlString(val);
      if (s) result.cachePath = s;
    } else if (key === "libs") {
      result.libs = parseTomlStringArray(val);
    } else if (key === "remappings") {
      const rawItems = parseTomlStringArray(val);
      result.remappings = rawItems.map(parseRemappingLine).filter((r): r is Remapping => r !== null);
    }
  }

  return result;
}

export function mergeRemappings(base: Remapping[], override: Remapping[]): Remapping[] {
  const map = new Map<string, Remapping>();
  for (const r of base) map.set((r.context ?? "") + ":" + r.prefix, r);
  for (const r of override) map.set((r.context ?? "") + ":" + r.prefix, r);
  return [...map.values()].sort((a, b) => b.prefix.length - a.prefix.length || (b.context?.length ?? 0) - (a.context?.length ?? 0));
}

export function loadFoundryConfig(dir: string): FoundryConfig | null {
  const root = resolve(dir);
  const tomlPath = join(root, "foundry.toml");
  if (!existsSync(tomlPath)) return null;
  try {
    if (!statSync(tomlPath).isFile()) return null;
  } catch {
    return null;
  }

  const parsed = parseFoundryToml(readFileSync(tomlPath, "utf8"));
  const remappingsTxtPath = join(root, "remappings.txt");
  const txtRemappings = existsSync(remappingsTxtPath) ? parseRemappingsTxt(readFileSync(remappingsTxtPath, "utf8")) : [];

  return {
    root,
    src: parsed.src ?? "src",
    libs: parsed.libs ?? ["lib"],
    out: parsed.out ?? "out",
    cachePath: parsed.cachePath ?? "cache",
    remappings: mergeRemappings(parsed.remappings ?? [], txtRemappings),
  };
}

export function findFoundryConfig(startPath: string): FoundryConfig | null {
  let cur = resolve(startPath);
  try {
    if (statSync(cur).isFile()) cur = dirname(cur);
  } catch {
    cur = dirname(cur);
  }
  while (true) {
    const cfg = loadFoundryConfig(cur);
    if (cfg) return cfg;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function normalizeVirtual(p: string): string {
  const norm = toPosix(normalize(p));
  return norm.startsWith("./") ? norm.slice(2) : norm;
}

export interface ResolveImportOptions {
  knownFiles: Map<string, string>; // normalized key -> canonical file path in scan
  foundry?: FoundryConfig | null;
  remappings?: Remapping[];
  baseDir?: string;
  allowDisk?: boolean;
}

/**
 * Resolve a Solidity import path against known in-memory files, Foundry remappings,
 * relative paths, and optionally on-disk files.
 */
export function resolveImportPath(importPath: string, fromFile: string, opts: ResolveImportOptions): string | null {
  const cleanImport = importPath.trim();
  if (!cleanImport) return null;

  const tryMatch = (candidate: string): string | null => {
    const norm = normalizeVirtual(candidate);
    const direct = opts.knownFiles.get(norm);
    if (direct) return direct;
    if (opts.baseDir) {
      const abs = isAbsolute(candidate) ? normalize(candidate) : resolve(opts.baseDir, candidate);
      const rel = normalizeVirtual(relative(opts.baseDir, abs));
      const byRel = opts.knownFiles.get(rel);
      if (byRel) return byRel;
      const byAbs = opts.knownFiles.get(normalizeVirtual(abs));
      if (byAbs) return byAbs;
      if (opts.allowDisk && existsSync(abs)) {
        try {
          if (statSync(abs).isFile()) return abs;
        } catch {
          // ignore
        }
      }
    } else if (opts.allowDisk && isAbsolute(candidate) && existsSync(candidate)) {
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // ignore
      }
    }
    return null;
  };

  // 1. Relative imports
  if (cleanImport.startsWith("./") || cleanImport.startsWith("../")) {
    const fromDir = dirname(fromFile);
    const joined = fromDir === "." ? cleanImport : join(fromDir, cleanImport);
    const found = tryMatch(joined);
    if (found) return found;
  }

  // 2. Remappings (from Foundry config + explicit options)
  const remappings = mergeRemappings(opts.foundry?.remappings ?? [], opts.remappings ?? []);
  const rootDir = opts.foundry?.root ?? opts.baseDir ?? "";
  const relFromRoot = rootDir && isAbsolute(fromFile) ? toPosix(relative(rootDir, fromFile)) : toPosix(fromFile);

  for (const r of remappings) {
    if (r.context && !relFromRoot.startsWith(r.context)) continue;
    if (cleanImport.startsWith(r.prefix)) {
      const mapped = r.target + cleanImport.slice(r.prefix.length);
      const candidate = rootDir ? join(rootDir, mapped) : mapped;
      const found = tryMatch(candidate);
      if (found) return found;
      const foundVirtual = tryMatch(mapped);
      if (foundVirtual) return foundVirtual;
    }
  }

  // 3. Direct path relative to Foundry root or project root
  if (opts.foundry) {
    const foundRoot = tryMatch(join(opts.foundry.root, cleanImport));
    if (foundRoot) return foundRoot;
    for (const lib of opts.foundry.libs) {
      const foundLib = tryMatch(join(opts.foundry.root, lib, cleanImport));
      if (foundLib) return foundLib;
    }
  }

  // 4. Direct match in known files or baseDir
  const direct = tryMatch(cleanImport);
  if (direct) return direct;

  // 5. Suffix match in known virtual files (common for Sourcify prefixed paths)
  const suffix = "/" + normalizeVirtual(cleanImport);
  const matches: string[] = [];
  for (const [k, v] of opts.knownFiles) {
    if (k.endsWith(suffix)) matches.push(v);
  }
  if (matches.length === 1) return matches[0];

  return null;
}
