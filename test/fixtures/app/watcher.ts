import { createPublicClient, webSocket } from "viem";
import { base } from "viem/chains";

const FLASHBLOCKS_WS = "wss://mainnet.flashblocks.base.org/ws";
// old: client.subscribe("pendingLogs")

export async function watch(client: any) {
  await client.request({ method: "eth_subscribe", params: ["newFlashblocks"] });
  const pending = await client.getBlock({ blockTag: "pending" });
  const latest = await client.getBlock({ blockTag: "latest" });
  return { pending, latest, FLASHBLOCKS_WS, base };
}
