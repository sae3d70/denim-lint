import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanSolidity } from "../src/solidity.js";
import { scanSources } from "../src/scan.js";
import { Finding } from "../src/model.js";

const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", name), "utf8");

function rulesAt(findings: Finding[], line: number): string[] {
  return findings.filter((f) => f.line === line).map((f) => f.rule);
}

function scan(src: string): Finding[] {
  const r = scanSolidity(src, "Test.sol");
  expect(r.problem).toBeUndefined();
  return r.findings;
}

describe("block-count durations", () => {
  const findings = scanSolidity(fixture("Timelock.sol"), "Timelock.sol").findings;

  it("flags elapsed blocks compared with a cooldown and resolves the constant", () => {
    const f = findings.find((x) => x.line === 17);
    expect(f?.rule).toBe("block-duration-check");
    expect(f?.severity).toBe("high");
    expect(f?.timing).toEqual({ blocks: "300", before: "10 minutes", after: "60 seconds" });
  });

  it("flags deadlines written as block.number + N and resolves expressions across constants", () => {
    const f = findings.find((x) => x.line === 22);
    expect(f?.rule).toBe("block-deadline-set");
    expect(f?.timing).toEqual({ blocks: "86,400", before: "2 days", after: "4.8 hours" });
  });

  it("follows a stored deadline through a mapping and a local copy", () => {
    expect(rulesAt(findings, 26)).toContain("block-deadline-check");
    expect(rulesAt(findings, 28)).toContain("block-deadline-check");
    expect(findings.find((x) => x.line === 26)?.timing?.after).toBe("4.8 hours");
  });

  it("flags per-block accrual through a stored elapsed count", () => {
    const f = findings.find((x) => x.line === 33);
    expect(f?.rule).toBe("per-block-accrual");
    expect(f?.related?.some((r) => r.line === 32)).toBe(true);
  });

  it("flags epochs derived from block.number", () => {
    expect(rulesAt(findings, 38)).toEqual(["block-epoch"]);
  });

  it("follows a local alias of block.number", () => {
    expect(rulesAt(findings, 43)).toContain("block-duration-check");
  });

  it("flags blockhash lookups and same-block guards at lower severity", () => {
    expect(findings.find((x) => x.line === 47)?.rule).toBe("blockhash-window");
    expect(findings.find((x) => x.line === 51)?.severity).toBe("low");
  });

  it("does not report plain stores of block.number above info", () => {
    for (const line of [18, 34, 42]) {
      const f = findings.filter((x) => x.line === line);
      expect(f.every((x) => x.severity === "info")).toBe(true);
    }
  });
});

describe("governance and clocks", () => {
  const findings = scanSolidity(fixture("Gov.sol"), "Gov.sol").findings;

  it("flags a Governor that keeps the default block-number clock", () => {
    expect(findings.find((x) => x.contract === "MyGov")?.rule).toBe("governor-block-clock");
  });

  it("does not flag a Governor that switches clock() to timestamps", () => {
    expect(findings.filter((x) => x.contract === "TimeGov")).toEqual([]);
  });

  it("flags clock() returning uint48(block.number)", () => {
    expect(findings.find((x) => x.contract === "VotesToken")?.rule).toBe("block-clock-cast");
  });

  it("treats snapshot block comparisons as ordering", () => {
    expect(findings.find((x) => x.line === 29)?.severity).toBe("info");
    expect(findings.find((x) => x.line === 34 && x.rule === "block-height-ordering")).toBeDefined();
  });

  it("flags EIP-2935 history lookups, observe() calls and assembly reads", () => {
    expect(rulesAt(findings, 46)).toContain("history-buffer-2935");
    expect(rulesAt(findings, 52)).toContain("twap-observation-window");
    expect(rulesAt(findings, 56)).toContain("assembly-block-number");
  });
});

describe("timestamp-based code", () => {
  const findings = scanSolidity(fixture("Safe.sol"), "Safe.sol").findings;

  it("reports nothing above info", () => {
    expect(findings.filter((f) => f.severity !== "info")).toEqual([]);
  });

  it("honours inline suppressions", () => {
    expect(findings.some((f) => f.rule === "blockhash-window")).toBe(false);
    expect(findings.some((f) => f.contract === "Ignored")).toBe(false);
  });
});

describe("patterns", () => {
  it("flags reward accrual written inline", () => {
    const f = scan("contract R { uint256 last; uint256 rate; function c() external { uint256 r = (block.number - last) * rate; } }");
    expect(f.some((x) => x.rule === "per-block-accrual")).toBe(true);
  });

  it("does not flag a block rate measured against elapsed seconds", () => {
    const f = scan("contract R { struct P { uint256 blk; uint256 ts; } P last; function c() external view returns (uint256) { return (block.number - last.blk) / (block.timestamp - last.ts); } }");
    expect(f.some((x) => x.severity === "high")).toBe(false);
  });

  it("flags comparisons of the form block.number >= start + period", () => {
    const f = scan("contract R { uint256 start; uint256 constant PERIOD = 7200; function c() external view returns (bool) { return block.number >= start + PERIOD; } }");
    const hit = f.find((x) => x.rule === "block-duration-check");
    expect(hit).toBeDefined();
    expect(hit?.timing?.before).toBe("4 hours");
    expect(hit?.timing?.after).toBe("24 minutes");
  });

  it("flags deadlines incremented with +=", () => {
    const f = scan("contract R { mapping(address => uint256) locks; function d() external { locks[msg.sender] = block.number; locks[msg.sender] += 50; } }");
    expect(f.some((x) => x.rule === "block-deadline-set")).toBe(true);
  });

  it("resolves constants declared in another file of the same scan", () => {
    const r = scanSources([
      { path: "Config.sol", content: "uint256 constant LOCK_BLOCKS = 1800;" },
      { path: "Vault.sol", content: "contract Vault { mapping(address => uint256) s; function w() external view { require(block.number - s[msg.sender] > LOCK_BLOCKS); } }" },
    ]);
    expect(r.findings.find((x) => x.rule === "block-duration-check")?.timing?.blocks).toBe("1,800");
  });

  it("reports parse errors without throwing", () => {
    const r = scanSolidity("contract Broken { function f() public { if ( } }", "Broken.sol");
    expect(r.problem?.file).toBe("Broken.sol");
  });

  it("handles older pragma syntax", () => {
    const r = scanSolidity("pragma solidity ^0.4.24; contract Old { uint start; function f() public { if (block.number - start >= 100) { start = block.number; } } }", "Old.sol");
    expect(r.problem).toBeUndefined();
    expect(r.findings.some((x) => x.rule === "block-duration-check")).toBe(true);
  });
});
