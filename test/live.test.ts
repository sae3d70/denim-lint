import { describe, expect, it } from "vitest";
import { measureCadence, summarizeCadence } from "../src/cadence.js";
import { fetchVerifiedSources } from "../src/sourcify.js";
import { scanSources } from "../src/scan.js";

describe("cadence summary", () => {
  it("detects 200ms blocks from millisecond timestamps", () => {
    const samples = [0, 1, 2, 3].map((i) => ({ number: 1000 + i * 100, timestamp: 1_700_000_000 + i * 20, timestampMs: 1_700_000_000_000 + i * 20_000 }));
    const r = summarizeCadence("Base mainnet", "local", samples);
    expect(r.averageBlockSeconds).toBe(0.2);
    expect(r.denimActive).toBe(true);
  });

  it("recognises the old 2 second cadence", () => {
    const samples = [0, 1].map((i) => ({ number: 1000 + i * 50, timestamp: 1_700_000_000 + i * 100 }));
    const r = summarizeCadence("Base mainnet", "local", samples);
    expect(r.inferredRegime).toBe("2s");
  });
});

const live = process.env.DENIM_LINT_LIVE === "1";

describe.skipIf(!live)("live Base reads", () => {
  it("measures 200ms blocks on Base mainnet", async () => {
    const r = await measureCadence({ network: "base", blocks: 3000 });
    expect(r.averageBlockSeconds).toBeGreaterThan(0.15);
    expect(r.averageBlockSeconds).toBeLessThan(0.3);
  }, 30_000);

  it("measures 200ms blocks on Base Sepolia", async () => {
    const r = await measureCadence({ network: "base-sepolia", blocks: 3000 });
    expect(r.inferredRegime).toBe("200ms");
  }, 30_000);

  it("fetches verified sources from Sourcify and scans them", async () => {
    const src = await fetchVerifiedSources("0xeBf418Fe2512e7E6bd9b87a8F0f294aCDC67e6B4", "base");
    expect(src.name).toBe("VotingEscrow");
    const r = scanSources(src.files, { offchain: false });
    expect(r.parseProblems).toEqual([]);
    expect(r.findings.some((f) => f.rule === "same-block-guard")).toBe(true);
  }, 30_000);

  it("follows a proxy to its implementation", async () => {
    const src = await fetchVerifiedSources("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "base");
    expect(src.implementations.length).toBeGreaterThan(0);
  }, 30_000);
});
