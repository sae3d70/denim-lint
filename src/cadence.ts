import { BaseNetwork, CHAINS } from "./sourcify.js";

export interface BlockSample {
  number: number;
  timestamp: number;
  timestampMs?: number;
}

export interface CadenceReport {
  network: string;
  rpc: string;
  latestBlock: number;
  sampledBlocks: number;
  spanBlocks: number;
  spanSeconds: number;
  averageBlockSeconds: number;
  usedMillisecondTimestamps: boolean;
  inferredRegime: "200ms" | "2s" | "other";
  denimActive: boolean;
  blocksPerDay: number;
  notes: string[];
}

async function rpc(url: string, method: string, params: unknown[], fetchImpl: typeof fetch): Promise<any> {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status} from ${url}`);
  const body: any = await res.json();
  if (body.error) throw new Error(`RPC error ${body.error.code}: ${body.error.message}`);
  return body.result;
}

function toSample(b: any): BlockSample {
  return {
    number: Number(BigInt(b.number)),
    timestamp: Number(BigInt(b.timestamp)),
    timestampMs: b.timestampMs !== undefined && b.timestampMs !== null ? Number(BigInt(b.timestampMs)) : undefined,
  };
}

export function summarizeCadence(network: string, rpcUrl: string, samples: BlockSample[]): CadenceReport {
  if (samples.length < 2) throw new Error("Need at least two blocks to measure cadence");
  const sorted = [...samples].sort((a, b) => a.number - b.number);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const spanBlocks = last.number - first.number;
  const useMs = sorted.every((s) => s.timestampMs !== undefined);
  const spanMs = useMs ? last.timestampMs! - first.timestampMs! : (last.timestamp - first.timestamp) * 1000;
  const spanSeconds = spanMs / 1000;
  const avg = spanBlocks > 0 ? spanSeconds / spanBlocks : NaN;
  let regime: CadenceReport["inferredRegime"] = "other";
  if (avg > 0.1 && avg < 0.4) regime = "200ms";
  else if (avg > 1.5 && avg < 2.5) regime = "2s";
  const notes: string[] = [];
  if (!useMs) notes.push("Some sampled blocks have no timestampMs field, so cadence uses whole-second timestamps.");
  if (regime === "200ms") {
    notes.push("Blocks arrive about every 200ms: block counts written for 2-second blocks run 10x faster in wall-clock time.");
    notes.push("blockhash() reaches 256 blocks (about 51 seconds); the EIP-2935 buffer holds 8191 blocks (about 27 minutes).");
  }
  return {
    network,
    rpc: rpcUrl,
    latestBlock: last.number,
    sampledBlocks: sorted.length,
    spanBlocks,
    spanSeconds,
    averageBlockSeconds: Math.round(avg * 10000) / 10000,
    usedMillisecondTimestamps: useMs,
    inferredRegime: regime,
    denimActive: regime === "200ms",
    blocksPerDay: avg > 0 ? Math.round(86400 / avg) : 0,
    notes,
  };
}

/** Measure live block cadence by sampling evenly spaced recent blocks (read-only RPC calls). */
export async function measureCadence(
  opts: { network?: BaseNetwork; rpcUrl?: string; blocks?: number; samples?: number; fetchImpl?: typeof fetch } = {},
): Promise<CadenceReport> {
  const network = opts.network ?? "base";
  const rpcUrl = opts.rpcUrl ?? CHAINS[network].rpc;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const span = Math.max(10, opts.blocks ?? 3000);
  const count = Math.min(Math.max(2, opts.samples ?? 7), span + 1);
  const latest = toSample(await rpc(rpcUrl, "eth_getBlockByNumber", ["latest", false], fetchImpl));
  const numbers: number[] = [];
  for (let i = 0; i < count; i++) numbers.push(latest.number - span + Math.round((span * i) / (count - 1)));
  const blocks = await Promise.all(
    numbers.map(async (n) => (n === latest.number ? null : toSample(await rpc(rpcUrl, "eth_getBlockByNumber", ["0x" + n.toString(16), false], fetchImpl)))),
  );
  const samples = blocks.map((b, i) => b ?? latest).filter((b) => b.number > 0);
  return summarizeCadence(CHAINS[network].label, rpcUrl, samples);
}
