import { Finding, RULES, ScanResult, Severity, SEVERITY_ORDER } from "./model.js";

export interface ReportMeta {
  target?: string;
  extra?: Record<string, unknown>;
}

const COLORS: Record<Severity, string> = { high: "\x1b[31m", medium: "\x1b[33m", low: "\x1b[36m", info: "\x1b[90m" };
const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";

export function countBySeverity(findings: Finding[]): Record<Severity, number> {
  const c: Record<Severity, number> = { high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) c[f.severity]++;
  return c;
}

export function formatPretty(result: ScanResult, opts: { color?: boolean; verbose?: boolean; meta?: ReportMeta } = {}): string {
  const color = opts.color ?? false;
  const paint = (code: string, s: string) => (color ? code + s + RESET : s);
  const out: string[] = [];
  let currentFile = "";
  for (const f of result.findings) {
    if (f.file !== currentFile) {
      if (currentFile) out.push("");
      currentFile = f.file;
      out.push(paint(BOLD, f.file));
    }
    const where = `${f.line}:${f.column}`.padEnd(9);
    const sev = f.severity.padEnd(6);
    const scope = [f.contract, f.function].filter(Boolean).join(".");
    out.push(`  ${where} ${paint(COLORS[f.severity], sev)}  ${f.rule}${scope ? paint(DIM, "  " + scope) : ""}`);
    out.push(`             ${f.snippet}`);
    const rule = RULES[f.rule];
    if (f.timing) {
      out.push(`             ${paint(DIM, `${f.timing.blocks} blocks = ${f.timing.before} before Denim, ${f.timing.after} after`) }`);
    }
    if (f.detail) out.push(`             ${paint(DIM, f.detail)}`);
    if (opts.verbose) {
      out.push(`             ${paint(DIM, rule.effect)}`);
      out.push(`             ${paint(DIM, "fix: " + rule.fix)}`);
      for (const r of f.related ?? []) out.push(`             ${paint(DIM, `related ${r.file}:${r.line}  ${r.snippet}`)}`);
    }
  }
  if (result.findings.length) out.push("");
  for (const p of result.parseProblems) out.push(`warning: could not parse ${p.file}: ${p.message}`);
  const c = countBySeverity(result.findings);
  const total = result.findings.length;
  const summary =
    total === 0
      ? `No findings in ${result.filesScanned.length} file(s).`
      : `${total} finding(s) in ${result.filesScanned.length} file(s): ${c.high} high, ${c.medium} medium, ${c.low} low, ${c.info} info.`;
  out.push(summary);
  if (total > 0 && !opts.verbose) out.push(paint(DIM, "Run with --verbose to see the Denim impact and suggested fix for each finding."));
  return out.join("\n");
}

export function formatJson(result: ScanResult, meta: ReportMeta = {}): string {
  return JSON.stringify(
    {
      tool: "denim-lint",
      target: meta.target,
      ...meta.extra,
      filesScanned: result.filesScanned.length,
      summary: countBySeverity(result.findings),
      findings: result.findings.map((f) => ({ ...f, title: RULES[f.rule].title, effect: RULES[f.rule].effect, fix: RULES[f.rule].fix })),
      parseProblems: result.parseProblems,
    },
    null,
    2,
  );
}

function sarifLevel(s: Severity): string {
  if (s === "high") return "error";
  if (s === "medium") return "warning";
  return "note";
}

export function formatSarif(result: ScanResult, version: string): string {
  const rules = Object.values(RULES).map((r) => ({
    id: r.id,
    name: r.id,
    shortDescription: { text: r.title },
    fullDescription: { text: r.effect },
    help: { text: r.fix },
    defaultConfiguration: { level: sarifLevel(r.severity) },
  }));
  return JSON.stringify(
    {
      $schema: "https://json.schemastore.org/sarif-2.1.0.json",
      version: "2.1.0",
      runs: [
        {
          tool: { driver: { name: "denim-lint", version, informationUri: "https://github.com/sae3d70/denim-lint", rules } },
          results: result.findings.map((f) => ({
            ruleId: f.rule,
            level: sarifLevel(f.severity),
            message: {
              text:
                RULES[f.rule].title +
                ": " +
                RULES[f.rule].effect +
                (f.timing ? ` (${f.timing.blocks} blocks: ${f.timing.before} before Denim, ${f.timing.after} after)` : ""),
            },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: f.file.replace(/\\/g, "/") },
                  region: { startLine: f.line, startColumn: f.column },
                },
              },
            ],
          })),
        },
      ],
    },
    null,
    2,
  );
}

export function formatGithub(result: ScanResult): string {
  const esc = (s: string) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  return result.findings
    .map((f) => {
      const kind = SEVERITY_ORDER[f.severity] >= 3 ? "error" : SEVERITY_ORDER[f.severity] >= 2 ? "warning" : "notice";
      const msg = `${RULES[f.rule].title}: ${RULES[f.rule].effect}` + (f.timing ? ` (${f.timing.blocks} blocks: ${f.timing.before} before Denim, ${f.timing.after} after)` : "");
      return `::${kind} file=${f.file},line=${f.line},col=${f.column},title=denim-lint ${f.rule}::${esc(msg)}`;
    })
    .join("\n");
}

function escMdCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export function formatMarkdown(result: ScanResult, meta: ReportMeta = {}): string {
  const out: string[] = [];
  const c = countBySeverity(result.findings);
  const total = result.findings.length;

  out.push("# denim-lint report");
  out.push("");
  if (meta.target) out.push(`- **Target:** \`${meta.target}\``);
  out.push(`- **Files scanned:** ${result.filesScanned.length}`);
  out.push(`- **Findings:** ${total} (${c.high} high, ${c.medium} medium, ${c.low} low, ${c.info} info)`);
  out.push("");

  if (total === 0) {
    out.push(`No findings in ${result.filesScanned.length} file(s).`);
  } else {
    out.push("## Summary");
    out.push("");
    out.push("| Severity | Rule | Location | Denim timing | Fix |");
    out.push("| --- | --- | --- | --- | --- |");
    for (const f of result.findings) {
      const rule = RULES[f.rule];
      const loc = `\`${f.file}:${f.line}\``;
      const timing = f.timing ? `${f.timing.blocks} blocks: ${f.timing.before} -> ${f.timing.after}` : "-";
      out.push(`| ${f.severity} | \`${f.rule}\` | ${escMdCell(loc)} | ${escMdCell(timing)} | ${escMdCell(rule.fix)} |`);
    }

    out.push("");
    out.push("## Details");
    out.push("");
    for (const f of result.findings) {
      const rule = RULES[f.rule];
      const scope = [f.contract, f.function].filter(Boolean).join(".");
      out.push(`### [${f.severity.toUpperCase()}] \`${f.rule}\` — \`${f.file}:${f.line}\`${scope ? ` (${scope})` : ""}`);
      out.push("");
      out.push(`\`\`\`solidity`);
      out.push(f.snippet);
      out.push(`\`\`\``);
      out.push("");
      if (f.timing) {
        out.push(`- **Denim timing:** ${f.timing.blocks} blocks = ${f.timing.before} before Denim, ${f.timing.after} after`);
      }
      if (f.detail) out.push(`- **Note:** ${f.detail}`);
      out.push(`- **Impact:** ${rule.effect}`);
      out.push(`- **Fix:** ${rule.fix}`);
      if (f.related?.length) {
        for (const r of f.related) {
          out.push(`- **Related:** \`${r.file}:${r.line}\` — \`${r.snippet}\``);
        }
      }
      out.push("");
    }
  }

  if (result.parseProblems.length) {
    out.push("## Parse warnings");
    out.push("");
    for (const p of result.parseProblems) {
      out.push(`- \`${p.file}\`: ${p.message}`);
    }
    out.push("");
  }

  return out.join("\n").trimEnd();
}
