export type Severity = "high" | "medium" | "low" | "info";

export const SEVERITY_ORDER: Record<Severity, number> = { high: 3, medium: 2, low: 1, info: 0 };

export type RuleId =
  | "block-duration-check"
  | "block-deadline-set"
  | "block-deadline-check"
  | "block-period-compare"
  | "per-block-accrual"
  | "block-epoch"
  | "block-clock-cast"
  | "block-number-unknown"
  | "same-block-guard"
  | "block-height-ordering"
  | "block-height-key"
  | "blockhash-window"
  | "history-buffer-2935"
  | "twap-observation-window"
  | "governor-block-clock"
  | "assembly-block-number"
  | "flashblocks-subscription"
  | "flashblocks-endpoint"
  | "pending-block-tag"
  | "block-polling-interval";

export interface RuleInfo {
  id: RuleId;
  severity: Severity;
  title: string;
  effect: string;
  fix: string;
}

export const RULES: Record<RuleId, RuleInfo> = {
  "block-duration-check": {
    id: "block-duration-check",
    severity: "high",
    title: "Duration measured in blocks",
    effect: "The elapsed block count is compared with a limit, so the wait ends 10x sooner in wall-clock time since Denim.",
    fix: "Store block.timestamp at the start and compare block.timestamp - start against a duration in seconds. If the block count is governance-tunable, multiply it by 10.",
  },
  "block-deadline-set": {
    id: "block-deadline-set",
    severity: "high",
    title: "Deadline stored as block.number + N",
    effect: "A deadline written as a future block number is reached 10x sooner in wall-clock time since Denim.",
    fix: "Store block.timestamp + duration instead, or multiply the block offset by 10 where it is configurable.",
  },
  "block-deadline-check": {
    id: "block-deadline-check",
    severity: "high",
    title: "Stored block deadline checked against block.number",
    effect: "This value was stored as block.number + N, so the deadline it encodes now arrives 10x sooner in wall-clock time.",
    fix: "Move the deadline to a timestamp, or multiply the offset used when the deadline is written by 10.",
  },
  "block-period-compare": {
    id: "block-period-compare",
    severity: "high",
    title: "Block count compared with a named period",
    effect: "A block count is compared with a value whose name describes a period, delay or limit, which suggests a duration that now runs 10x faster.",
    fix: "Confirm whether the period is meant as wall-clock time. If so, switch to block.timestamp or scale the period by 10.",
  },
  "per-block-accrual": {
    id: "per-block-accrual",
    severity: "high",
    title: "Amount scaled by elapsed blocks",
    effect: "Rewards, interest or fees computed per block now accrue about 10x faster per unit of real time.",
    fix: "Accrue per second with block.timestamp, or divide the per-block rate by 10.",
  },
  "block-epoch": {
    id: "block-epoch",
    severity: "medium",
    title: "Epoch or period derived from block.number",
    effect: "Dividing or taking the modulo of block.number makes epochs and per-period resets cycle 10x faster.",
    fix: "Derive the epoch from block.timestamp, or multiply the blocks-per-epoch constant by 10.",
  },
  "block-clock-cast": {
    id: "block-clock-cast",
    severity: "high",
    title: "block.number converted to a clock value",
    effect: "A block number cast to a smaller integer (for example uint48 for ERC-6372 checkpoints) is a block-based clock, so voting delays and periods counted on it shrink 10x.",
    fix: "Override clock() to return uint48(block.timestamp) and CLOCK_MODE() to return mode=timestamp, or scale voting delay and period by 10.",
  },
  "block-number-unknown": {
    id: "block-number-unknown",
    severity: "medium",
    title: "block.number used in a way the scanner cannot classify",
    effect: "The value flows into arithmetic, a call or storage in a way that may encode a duration.",
    fix: "Review manually whether this block count stands for a length of time.",
  },
  "same-block-guard": {
    id: "same-block-guard",
    severity: "low",
    title: "Same-block check",
    effect: "Equality with a stored block number only limits actions inside one block. Since Denim a block lasts 200ms, so the window is 10x shorter, which rarely breaks logic but can change rate limits keyed per block.",
    fix: "Usually fine. Check if the guard was meant to rate-limit per unit of time.",
  },
  "block-height-ordering": {
    id: "block-height-ordering",
    severity: "info",
    title: "Block height used for ordering",
    effect: "Comparing two block heights (snapshots, checkpoints, birth blocks) orders events and does not measure a duration.",
    fix: "No change needed for Denim.",
  },
  "block-height-key": {
    id: "block-height-key",
    severity: "info",
    title: "block.number recorded or used as a key",
    effect: "Recording the current block or using it as an identifier or mapping key is not affected by Denim.",
    fix: "No change needed for Denim.",
  },
  "blockhash-window": {
    id: "blockhash-window",
    severity: "medium",
    title: "blockhash() lookup",
    effect: "blockhash() only reaches the last 256 blocks. That window shrank from about 8.5 minutes to about 51 seconds, and a lookup past it returns zero instead of reverting.",
    fix: "Check the longest delay between the block and the lookup. Store the hash when it is produced if the delay can exceed 51 seconds.",
  },
  "history-buffer-2935": {
    id: "history-buffer-2935",
    severity: "medium",
    title: "EIP-2935 history buffer lookup",
    effect: "The EIP-2935 history contract keeps 8191 block hashes. That window shrank from about 4.5 hours to about 27 minutes.",
    fix: "Check the end-to-end latency of the proof or bridge flow, and carry the hash captured at the time of use.",
  },
  "twap-observation-window": {
    id: "twap-observation-window",
    severity: "low",
    title: "Uniswap V3 style observe() call",
    effect: "TWAP values stay correct, but a fixed observation cardinality spans as little as half the wall-clock history, so long lookbacks can revert with OLD sooner.",
    fix: "Check the pool's observation cardinality against the longest lookback used.",
  },
  "governor-block-clock": {
    id: "governor-block-clock",
    severity: "high",
    title: "Governance contract on the default block-number clock",
    effect: "OpenZeppelin Governor and Votes use block.number as the clock unless clock() is overridden, so voting delay and voting period shrink 10x.",
    fix: "Override clock() and CLOCK_MODE() to use timestamps, or multiply votingDelay and votingPeriod by 10.",
  },
  "assembly-block-number": {
    id: "assembly-block-number",
    severity: "low",
    title: "block.number read in inline assembly",
    effect: "Inline assembly is not analyzed further. If the value feeds a duration, it is affected like any other block count.",
    fix: "Review the assembly manually.",
  },
  "flashblocks-subscription": {
    id: "flashblocks-subscription",
    severity: "high",
    title: "Retired Flashblocks subscription",
    effect: "Base stopped producing Flashblocks at Denim, so newFlashblocks, pendingLogs and newFlashblockTransactions deliver nothing.",
    fix: "Use eth_subscribe(\"newHeads\") or eth_subscribe(\"logs\").",
  },
  "flashblocks-endpoint": {
    id: "flashblocks-endpoint",
    severity: "high",
    title: "Retired Flashblocks WebSocket endpoint",
    effect: "wss://mainnet.flashblocks.base.org/ws and wss://sepolia.flashblocks.base.org/ws were turned off on November 19, 2026.",
    fix: "Remove the endpoint and read canonical blocks from a regular Base WebSocket RPC.",
  },
  "pending-block-tag": {
    id: "pending-block-tag",
    severity: "medium",
    title: "\"pending\" block tag",
    effect: "Flashblocks integrations read preconfirmed state with the pending tag. Nothing maps onto it after Denim; canonical reads return settled 200ms blocks.",
    fix: "Use \"latest\" or omit the tag, unless you rely on pending state for another reason.",
  },
  "block-polling-interval": {
    id: "block-polling-interval",
    severity: "info",
    title: "Polling interval",
    effect: "A polling loop now sees about ten new blocks per tick instead of one. Usually harmless, but indexers that step one block per tick fall behind.",
    fix: "Page through block ranges instead of assuming one new block per poll.",
  },
};

export interface Timing {
  blocks: string;
  before: string;
  after: string;
}

export interface Finding {
  rule: RuleId;
  severity: Severity;
  file: string;
  line: number;
  column: number;
  contract?: string;
  function?: string;
  snippet: string;
  detail?: string;
  timing?: Timing;
  related?: { file: string; line: number; snippet: string }[];
}

export interface ParseProblem {
  file: string;
  message: string;
}

export interface ScanResult {
  findings: Finding[];
  filesScanned: string[];
  parseProblems: ParseProblem[];
}
