export type BaseNetwork = "base" | "base-sepolia";

export const CHAINS: Record<BaseNetwork, { chainId: number; rpc: string; label: string }> = {
  base: { chainId: 8453, rpc: "https://mainnet.base.org", label: "Base mainnet" },
  "base-sepolia": { chainId: 84532, rpc: "https://sepolia.base.org", label: "Base Sepolia" },
};

export interface VerifiedSources {
  address: string;
  chainId: number;
  name: string;
  match: string;
  files: { path: string; content: string }[];
  implementations: { address: string; name?: string }[];
}

const SOURCIFY = "https://sourcify.dev/server";

export function isAddress(s: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(s);
}

async function getJson(url: string, fetchImpl: typeof fetch): Promise<{ status: number; body: any }> {
  const res = await fetchImpl(url, { headers: { accept: "application/json" } });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

/** Fetch verified Solidity sources for a contract from Sourcify (repository v2 API). */
export async function fetchVerifiedSources(
  address: string,
  network: BaseNetwork,
  fetchImpl: typeof fetch = fetch,
): Promise<VerifiedSources> {
  if (!isAddress(address)) throw new Error("Not a valid address: " + address);
  const chainId = CHAINS[network].chainId;
  const url = `${SOURCIFY}/v2/contract/${chainId}/${address}?fields=sources,compilation,proxyResolution`;
  const { status, body } = await getJson(url, fetchImpl);
  if (status === 404) {
    throw new Error(
      `${address} is not verified on Sourcify for ${CHAINS[network].label} (chain ${chainId}). ` +
        "Download the verified source from the block explorer and scan it as a local path instead.",
    );
  }
  if (status !== 200 || !body?.sources) {
    throw new Error(`Sourcify request failed with HTTP ${status} for ${address}`);
  }
  const files = Object.entries(body.sources as Record<string, { content: string }>).map(([path, v]) => ({
    path,
    content: v.content,
  }));
  const implementations = (body.proxyResolution?.implementations ?? []).map((i: any) => ({ address: i.address, name: i.name }));
  return {
    address,
    chainId,
    name: body.compilation?.name ?? "unknown",
    match: body.match ?? "unknown",
    files,
    implementations,
  };
}
