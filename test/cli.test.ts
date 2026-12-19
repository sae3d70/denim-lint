import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..");
const cli = join(root, "dist", "cli.js");

function run(args: string[]): { code: number; out: string; err: string } {
  try {
    const out = execFileSync("node", [cli, ...args], { cwd: root, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    return { code: 0, out, err: "" };
  } catch (e: any) {
    return { code: e.status, out: e.stdout ?? "", err: e.stderr ?? "" };
  }
}

describe("cli", () => {
  it("prints help", () => {
    const r = run(["--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("denim-lint address");
  });

  it("lists rules", () => {
    const r = run(["rules"]);
    expect(r.out).toContain("block-duration-check");
  });

  it("exits 1 when high findings exist", () => {
    const r = run(["test/fixtures", "--no-color"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("block-duration-check");
  });

  it("exits 0 with --fail-on none", () => {
    expect(run(["test/fixtures", "--fail-on", "none"]).code).toBe(0);
  });

  it("exits 0 for timestamp-only code", () => {
    expect(run(["test/fixtures/Safe.sol"]).code).toBe(0);
  });

  it("writes valid JSON and SARIF", () => {
    const j = JSON.parse(run(["test/fixtures", "--format", "json", "--fail-on", "none"]).out);
    expect(j.tool).toBe("denim-lint");
    expect(j.summary.high).toBeGreaterThan(0);
    const s = JSON.parse(run(["test/fixtures", "--format", "sarif", "--fail-on", "none"]).out);
    expect(s.version).toBe("2.1.0");
    expect(s.runs[0].results.length).toBe(j.findings.length);
  });

  it("writes GitHub annotations", () => {
    const r = run(["test/fixtures", "--format", "github", "--fail-on", "none"]);
    expect(r.out).toMatch(/^::error file=test\/fixtures\//m);
  });

  it("writes a Markdown audit report", () => {
    const r = run(["test/fixtures", "--format", "markdown", "--fail-on", "none"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("# denim-lint report");
    expect(r.out).toContain("| Severity | Rule | Location | Denim timing | Fix |");
    expect(r.out).toContain("block-duration-check");
  });

  it("rejects bad flags with exit code 2", () => {
    const r = run(["test/fixtures", "--format", "xml"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--format");
  });

  it("reports missing paths with exit code 2", () => {
    expect(run(["does-not-exist"]).code).toBe(2);
  });
});
