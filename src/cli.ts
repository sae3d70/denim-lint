#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { measureCadence } from "./cadence.js";
import { RULES, SEVERITY_ORDER, Severity } from "./model.js";
import { formatGithub, formatJson, formatMarkdown, formatPretty, formatSarif } from "./report.js";
import { filterSeverity, scanPaths, scanSources } from "./scan.js";
import { BaseNetwork, CHAINS, fetchVerifiedSources } from "./sourcify.js";

const VERSION: string = (() => {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).version;
  } catch {
    return "0.0.0";
  }
})();

const HELP = `denim-lint ${VERSION}
Find block-count timing assumptions that the Base Denim upgrade (200ms blocks) changed.

Usage:
  denim-lint [paths...]                 Scan Solidity files and folders (default: current directory)
  denim-lint address <0x...>            Scan the verified source of a contract on Base via Sourcify
  denim-lint cadence                    Measure live Base block cadence over RPC
  denim-lint rules                      List rules

Options:
  --network <base|base-sepolia>         Network for address and cadence (default: base)
  --rpc <url>                           RPC URL for cadence (default: public Base endpoint)
  --blocks <n>                          Block span sampled by cadence (default: 3000)
  --format <pretty|json|sarif|github|markdown>  Output format (default: pretty)
  --min-severity <high|medium|low|info> Hide findings below this severity (default: low)
  --fail-on <high|medium|low|info|none> Exit with code 1 if a finding reaches this severity (default: high)
  --no-offchain                         Skip TypeScript, JavaScript and config files (Flashblocks leftovers)
  --include-deps                        Also scan lib/ folders
  --all                                 Scan the whole directory even when foundry.toml is present
  --follow-proxy                        For address: also scan verified implementations of a proxy
  --verbose                             Show impact, suggested fix and related lines
  --no-color                            Disable colors
  -h, --help                            Show help
  -v, --version                         Show version

Inline suppression in Solidity or offchain files:
  // denim-lint-disable-next-line [rule]
  // denim-lint-disable-line [rule]
  // denim-lint-disable-file

Exit codes: 0 ok, 1 findings at or above --fail-on, 2 usage or runtime error.
`;

interface Args {
  _: string[];
  flags: Map<string, string | boolean>;
}

const VALUE_FLAGS = new Set(["--network", "--rpc", "--blocks", "--format", "--min-severity", "--fail-on"]);

function parseArgs(argv: string[]): Args {
  const _: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        flags.set(a.slice(0, eq), a.slice(eq + 1));
      } else if (VALUE_FLAGS.has(a)) {
        const v = argv[++i];
        if (v === undefined) throw new Error(`${a} needs a value`);
        flags.set(a, v);
      } else flags.set(a, true);
    } else if (a === "-h") flags.set("--help", true);
    else if (a === "-v") flags.set("--version", true);
    else _.push(a);
  }
  return { _, flags };
}

function severityFlag(flags: Map<string, string | boolean>, name: string, fallback: string): Severity | "none" {
  const v = String(flags.get(name) ?? fallback);
  if (v === "none" && name === "--fail-on") return "none";
  if (!(v in SEVERITY_ORDER)) throw new Error(`${name} must be one of high, medium, low, info${name === "--fail-on" ? ", none" : ""}`);
  return v as Severity;
}

function networkFlag(flags: Map<string, string | boolean>): BaseNetwork {
  const v = String(flags.get("--network") ?? "base");
  if (!(v in CHAINS)) throw new Error("--network must be base or base-sepolia");
  return v as BaseNetwork;
}

export async function main(argv: string[]): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e: any) {
    console.error("error: " + e.message);
    return 2;
  }
  const { flags } = args;
  if (flags.get("--help")) {
    process.stdout.write(HELP);
    return 0;
  }
  if (flags.get("--version")) {
    console.log(VERSION);
    return 0;
  }
  try {
    const cmd = args._[0];
    if (cmd === "rules") {
      for (const r of Object.values(RULES)) console.log(`${r.severity.padEnd(6)}  ${r.id.padEnd(26)}  ${r.title}`);
      return 0;
    }
    if (cmd === "cadence") {
      const network = networkFlag(flags);
      const rpcUrl = flags.get("--rpc") ? String(flags.get("--rpc")) : undefined;
      const blocks = flags.get("--blocks") ? Number(flags.get("--blocks")) : undefined;
      const rep = await measureCadence({ network, rpcUrl, blocks });
      if (flags.get("--format") === "json") console.log(JSON.stringify(rep, null, 2));
      else {
        console.log(`${rep.network} via ${rep.rpc}`);
        console.log(`latest block        ${rep.latestBlock.toLocaleString("en-US")}`);
        console.log(`sampled             ${rep.sampledBlocks} blocks across ${rep.spanBlocks.toLocaleString("en-US")} blocks (${rep.spanSeconds.toLocaleString("en-US")} s)`);
        console.log(`average block time  ${rep.averageBlockSeconds} s (${rep.inferredRegime})`);
        console.log(`blocks per day      about ${rep.blocksPerDay.toLocaleString("en-US")}`);
        console.log(`Denim 200ms blocks  ${rep.denimActive ? "active" : "not detected"}`);
        for (const n of rep.notes) console.log("note: " + n);
      }
      return 0;
    }

    const format = String(flags.get("--format") ?? "pretty");
    if (!["pretty", "json", "sarif", "github", "markdown"].includes(format)) throw new Error("--format must be pretty, json, sarif, github or markdown");
    const minSeverity = severityFlag(flags, "--min-severity", "low") as Severity;
    const failOn = severityFlag(flags, "--fail-on", "high");
    const offchain = !flags.get("--no-offchain");
    const includeDependencies = !!flags.get("--include-deps");
    const foundryAuto = !flags.get("--all");

    let result;
    let target: string;
    const extra: Record<string, unknown> = {};
    if (cmd === "address") {
      const address = args._[1];
      if (!address) throw new Error("address command needs a contract address");
      const network = networkFlag(flags);
      const src = await fetchVerifiedSources(address, network);
      target = `${address} (${CHAINS[network].label}, ${src.name}, Sourcify match: ${src.match})`;
      const files = src.files.map((f) => ({ path: `${src.name}/${f.path}`, content: f.content }));
      extra.contract = { address, network, name: src.name, match: src.match, implementations: src.implementations };
      if (flags.get("--follow-proxy")) {
        for (const impl of src.implementations) {
          try {
            const is = await fetchVerifiedSources(impl.address, network);
            for (const f of is.files) files.push({ path: `${is.name}@${impl.address}/${f.path}`, content: f.content });
          } catch (e: any) {
            console.error(`warning: implementation ${impl.address}: ${e.message}`);
          }
        }
      } else if (src.implementations.length) {
        console.error(`note: ${address} is a proxy; implementations: ${src.implementations.map((i) => i.address).join(", ")} (use --follow-proxy to scan them)`);
      }
      result = scanSources(files, { offchain: false });
    } else {
      const paths = args._.length ? args._ : ["."];
      target = paths.join(" ");
      result = scanPaths(paths, { offchain, includeDependencies, foundryAuto });
    }

    const shown = { ...result, findings: filterSeverity(result.findings, minSeverity) };
    if (format === "json") console.log(formatJson(shown, { target, extra }));
    else if (format === "sarif") console.log(formatSarif(shown, VERSION));
    else if (format === "markdown") console.log(formatMarkdown(shown, { target, extra }));
    else if (format === "github") {
      const g = formatGithub(shown);
      if (g) console.log(g);
    } else {
      if (cmd === "address") console.log(target + "\n");
      const color = !flags.get("--no-color") && !!process.stdout.isTTY && !process.env.NO_COLOR;
      console.log(formatPretty(shown, { color, verbose: !!flags.get("--verbose") }));
    }

    if (failOn !== "none" && result.findings.some((f) => SEVERITY_ORDER[f.severity] >= SEVERITY_ORDER[failOn])) return 1;
    return 0;
  } catch (e: any) {
    console.error("error: " + (e?.message ?? String(e)));
    return 2;
  }
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && fileURLToPath(import.meta.url) === (process.argv[1].startsWith("/") ? process.argv[1] : join(process.cwd(), process.argv[1]));
  } catch {
    return false;
  }
})();

if (invokedDirectly || process.env.DENIM_LINT_CLI === "1") {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
