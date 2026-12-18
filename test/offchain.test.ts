import { describe, expect, it } from "vitest";
import { scanOffchain } from "../src/offchain.js";

describe("offchain Flashblocks leftovers", () => {
  it("finds retired subscriptions, endpoints and pending tags", () => {
    const src = [
      'const ws = "wss://mainnet.flashblocks.base.org/ws";',
      'await client.request({ method: "eth_subscribe", params: ["newFlashblocks"] });',
      'const b = await client.getBlock({ blockTag: "pending" });',
      'const c = await client.getBlock({ blockTag: "latest" });',
    ].join("\n");
    const rules = scanOffchain(src, "a.ts", ".ts").map((f) => [f.line, f.rule]);
    expect(rules).toEqual([
      [1, "flashblocks-endpoint"],
      [2, "flashblocks-subscription"],
      [3, "pending-block-tag"],
    ]);
  });

  it("ignores commented-out code", () => {
    const src = '// client.subscribe("pendingLogs")\n/* wss://sepolia.flashblocks.base.org/ws */\nconst x = 1;';
    expect(scanOffchain(src, "a.ts", ".ts")).toEqual([]);
  });

  it("handles python", () => {
    const src = 'FLASHBLOCKS = "wss://sepolia.flashblocks.base.org/ws"\n# old\nb = w3.eth.get_block("pending")';
    expect(scanOffchain(src, "a.py", ".py").map((f) => f.rule)).toEqual(["flashblocks-endpoint", "pending-block-tag"]);
  });

  it("finds pending tags in raw JSON-RPC payloads", () => {
    const src = 'await fetch(url, { body: JSON.stringify({ method: "eth_call", params: [tx, "pending"] }) });';
    expect(scanOffchain(src, "a.js", ".js").map((f) => f.rule)).toEqual(["pending-block-tag"]);
  });
});
