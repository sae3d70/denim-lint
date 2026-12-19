# denim-lint

Finds block-count timing assumptions that changed when the Base Denim upgrade went live.

Denim activated on Base Sepolia on October 21, 2026 and on Base mainnet on November 5, 2026. Base now seals a canonical block every 200 ms instead of every 2 seconds, so `block.number` advances ten times faster while `block.timestamp` still moves in whole seconds. Any duration a contract writes as a number of blocks now runs in a tenth of its intended wall-clock time: a 300-block cooldown that used to take 10 minutes now takes 1 minute, and a 2-day lock written as 86,400 blocks now ends after 4.8 hours. Base's own notes call this "the change most likely to break deployed code", and block counts baked into immutable contracts cannot be retuned.

`denim-lint` parses Solidity into an AST, tracks how `block.number` flows through local variables, stored deadlines and helper functions, and reports the places where a block count stands for time. It also flags leftovers from Flashblocks, which Denim retired, in TypeScript, JavaScript, Python and config files.

## Install

Requires Node.js 20 or newer.

```bash
git clone https://github.com/sae3d70/denim-lint.git
cd denim-lint
npm install
npm run build
npm link        # optional, puts `denim-lint` on your PATH
```

Without `npm link`, run `node dist/cli.js ...` instead of `denim-lint ...`.

## Usage

```bash
# Scan a Foundry project (reads foundry.toml src/ and remappings automatically)
denim-lint .

# Or scan a specific folder or file and output a Markdown report
denim-lint contracts --format markdown

# Scan the verified source of a deployed contract on Base, fetched from Sourcify
denim-lint address 0xeBf418Fe2512e7E6bd9b87a8F0f294aCDC67e6B4
denim-lint address 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 --follow-proxy

# Check the live block cadence over RPC
denim-lint cadence
denim-lint cadence --network base-sepolia
```

### Example output

```text
$ denim-lint test/fixtures/Timelock.sol
test/fixtures/Timelock.sol
  17:17     high    block-duration-check  Timelock.claim
             block.number - lastClaim[msg.sender] >= COOLDOWN_BLOCKS
             300 blocks = 10 minutes before Denim, 60 seconds after
  22:35     high    block-deadline-set  Timelock.lock
             block.number + DELAY
             86,400 blocks = 2 days before Denim, 4.8 hours after
  26:17     high    block-deadline-check  Timelock.withdraw
             block.number >= unlockBlock[msg.sender]
             86,400 blocks = 2 days before Denim, 4.8 hours after
  28:17     high    block-deadline-check  Timelock.withdraw
             end <= block.number
             86,400 blocks = 2 days before Denim, 4.8 hours after
             end was written as a future block number.
  33:16     high    per-block-accrual  Timelock.accrue
             elapsed * rewardPerBlock
             elapsed holds elapsed blocks.
  38:16     medium  block-epoch  Timelock.epoch
             block.number / BLOCKS_PER_DAY
             43,200 blocks = 24 hours before Denim, 2.4 hours after
  43:16     high    block-duration-check  Timelock.aliasCheck
             current - lastBlock > 10
             10 blocks = 20 seconds before Denim, 2 seconds after
  47:16     medium  blockhash-window  Timelock.prevHash
             blockhash(n)
  51:16     low     same-block-guard  Timelock.same
             lastClaim[a] == block.number

9 finding(s) in 1 file(s): 6 high, 2 medium, 1 low, 0 info.
```

`--verbose` adds what Denim changes for each finding, a suggested fix, and related lines such as where a deadline was stored.

Scanning a deployed contract:

```text
$ denim-lint address 0xeBf418Fe2512e7E6bd9b87a8F0f294aCDC67e6B4
0xeBf418Fe2512e7E6bd9b87a8F0f294aCDC67e6B4 (Base mainnet, VotingEscrow, Sourcify match: match)

VotingEscrow/VotingEscrow.sol
  3361:13   low     same-block-guard  VotingEscrow.balanceOfNFT
             ownershipChange[_tokenId] == block.number
  3470:13   low     same-block-guard  VotingEscrow._delegate
             ownershipChange[_delegator] == block.number

2 finding(s) in 1 file(s): 0 high, 0 medium, 2 low, 0 info.
```

Live cadence:

```text
$ denim-lint cadence
Base mainnet via https://mainnet.base.org
latest block        72,104,019
sampled             7 blocks across 3,000 blocks (600 s)
average block time  0.2 s (200ms)
blocks per day      about 432,000
Denim 200ms blocks  active
```

Flashblocks leftovers in app code:

```text
$ denim-lint test/fixtures/app
test/fixtures/app/watcher.ts
  4:25      high    flashblocks-endpoint
             const FLASHBLOCKS_WS = "wss://mainnet.flashblocks.base.org/ws";
  8:60      high    flashblocks-subscription
             await client.request({ method: "eth_subscribe", params: ["newFlashblocks"] });
  9:43      medium  pending-block-tag
             const pending = await client.getBlock({ blockTag: "pending" });
```

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--network <base\|base-sepolia>` | `base` | Network for `address` and `cadence` |
| `--rpc <url>` | public Base endpoint | RPC URL for `cadence` |
| `--blocks <n>` | `3000` | Block span sampled by `cadence` |
| `--format <pretty\|json\|sarif\|github\|markdown>` | `pretty` | Output format. SARIF works with GitHub code scanning; Markdown outputs a summary table and details |
| `--min-severity <high\|medium\|low\|info>` | `low` | Hide findings below this severity |
| `--fail-on <high\|medium\|low\|info\|none>` | `high` | Exit with code 1 when a finding reaches this severity |
| `--no-offchain` | off | Skip non-Solidity files |
| `--include-deps` | off | Also scan `lib/` folders |
| `--all` | off | Scan the whole directory even when `foundry.toml` is present |
| `--follow-proxy` | off | For `address`, also scan verified proxy implementations |
| `--verbose` | off | Show impact, fix and related lines |

Exit codes: 0 when nothing reaches `--fail-on`, 1 when something does, 2 for usage or network errors.

### Suppressing findings

```solidity
// denim-lint-disable-next-line blockhash-window
bytes32 h = blockhash(n);

uint256 x = block.number - start; // denim-lint-disable-line

// denim-lint-disable-file
```

## Rules

| Rule | Severity | What it catches |
| --- | --- | --- |
| `block-duration-check` | high | `block.number - start >= N`, `block.number >= start + N`, and the same through local aliases or stored elapsed counts |
| `block-deadline-set` | high | `unlockBlock = block.number + N`, `unlockBlock += N` |
| `block-deadline-check` | high | A stored deadline compared with `block.number`, including deadlines copied into locals or read from mappings |
| `block-period-compare` | high | A block count compared with a value whose name reads like a period, delay or limit |
| `per-block-accrual` | high | Rewards, interest or fees scaled by elapsed blocks |
| `block-clock-cast` | high | `clock()` returning `uint48(block.number)` |
| `governor-block-clock` | high | A `Governor` or `Votes` contract that does not override `clock()` |
| `block-epoch` | medium | `block.number / N` or `block.number % N` |
| `blockhash-window` | medium | `blockhash()`, whose reach fell from about 8.5 minutes to about 51 seconds |
| `history-buffer-2935` | medium | EIP-2935 history lookups, whose window fell from about 4.5 hours to about 27 minutes |
| `block-number-unknown` | medium | `block.number` flowing somewhere the analysis cannot classify |
| `same-block-guard` | low | `x == block.number` or `x != block.number` |
| `twap-observation-window` | low | Uniswap V3 style `observe()` calls |
| `assembly-block-number` | low | `number()` in inline assembly |
| `block-height-ordering`, `block-height-key` | info | Block heights used for ordering, snapshots or keys, which Denim does not affect |
| `flashblocks-subscription` | high | `newFlashblocks`, `newFlashblockTransactions`, `pendingLogs` |
| `flashblocks-endpoint` | high | `wss://mainnet.flashblocks.base.org/ws` and the Sepolia equivalent, turned off on November 19, 2026 |
| `pending-block-tag` | medium | Reads with the `"pending"` block tag |

When a block count is a literal or resolves to a constant (including constants declared in other files of the scan, and simple arithmetic on them), the finding shows the count converted to time before and after Denim.

## How it works

1. Each Solidity file is parsed with `@solidity-parser/parser`. Files that fail to parse are reported as warnings and skipped.
2. Imports are resolved across relative paths and `foundry.toml` / `remappings.txt` remappings. When a directory has a `foundry.toml`, `denim-lint` scans its configured `src` folder by default while still reading imported dependencies for constants and inheritance.
3. Constants, immutables and library constants (`Timing.LOCK_BLOCKS`) are resolved using the import and inheritance graph.
4. A symbol pass records what each variable holds: a plain block number, a future block number (`block.number + N`), or elapsed blocks (`block.number - start`). Assignments flow across inherited contracts in separate files, mappings, index access, casts and internal function returns.
4. Every `block.number` and every variable that carries one is classified by its parent expression: comparison, addition, subtraction, division, assignment, call, or storage.
5. Block deltas divided by elapsed seconds, such as `(block.number - last.blk) / (block.timestamp - last.ts)`, measure the block rate instead of assuming one, so they are not reported as accrual.
6. Offchain files are scanned for retired Flashblocks subscriptions, endpoints and `"pending"` tags, ignoring comments.

`cadence` samples evenly spaced recent blocks with `eth_getBlockByNumber` and uses the `timestampMs` field that Base added with Denim when every sampled block has it.

## Limitations

- This is a static heuristic, not a proof. Review each finding, and treat a clean report as a starting point rather than an audit.
- Cross-file tracking follows imports and contract inheritance. Values passed through external calls, storage structs or assembly are not followed.
- Contracts that are not verified on Sourcify cannot be scanned by address. Download their source and scan it as a local path.
- Proxy contracts: use `--follow-proxy` to scan the implementation Sourcify reports.

## Development

```bash
npm run build
npm run typecheck
npm test              # unit and CLI tests, no network
npm run test:live     # also reads Base mainnet, Base Sepolia and Sourcify
```

## References

- Base docs, 200ms Native Blocks: https://docs.base.org/upgrades/denim/200ms-blocks
- Base docs, Migrate from Flashblocks: https://docs.base.org/upgrades/denim/migrate-from-flashblocks

## License

MIT
