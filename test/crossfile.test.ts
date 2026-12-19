import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatMarkdown } from "../src/report.js";
import { loadFoundryConfig, parseFoundryToml, parseRemappingsTxt } from "../src/foundry.js";
import { listFiles, scanPaths, scanSources } from "../src/scan.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("cross-file Solidity resolution", () => {
  it("resolves imported constants and library constants with wall-clock timing", () => {
    const res = scanSources([
      {
        path: "src/Constants.sol",
        content: `
          pragma solidity ^0.8.24;
          uint256 constant FILE_DELAY = 300;
          library Timing {
            uint256 internal constant LOCK_BLOCKS = 43_200;
          }
        `,
      },
      {
        path: "src/Vault.sol",
        content: `
          pragma solidity ^0.8.24;
          import "./Constants.sol";
          contract Vault {
            mapping(address => uint256) public lastClaim;
            mapping(address => uint256) public unlockAt;
            function claim() external {
              require(block.number - lastClaim[msg.sender] >= FILE_DELAY);
              lastClaim[msg.sender] = block.number;
            }
            function lock() external {
              unlockAt[msg.sender] = block.number + Timing.LOCK_BLOCKS;
            }
          }
        `,
      },
    ]);

    const dur = res.findings.find((f) => f.rule === "block-duration-check");
    expect(dur?.timing?.blocks).toBe("300");
    expect(dur?.timing?.before).toBe("10 minutes");
    expect(dur?.timing?.after).toBe("60 seconds");

    const dead = res.findings.find((f) => f.rule === "block-deadline-set");
    expect(dead?.timing?.blocks).toBe("43,200");
    expect(dead?.timing?.before).toBe("24 hours");
    expect(dead?.timing?.after).toBe("2.4 hours");
  });

  it("disambiguates same-named constants via import graph", () => {
    const res = scanSources([
      {
        path: "src/Short.sol",
        content: `
          pragma solidity ^0.8.24;
          uint256 constant DELAY = 60;
        `,
      },
      {
        path: "src/Long.sol",
        content: `
          pragma solidity ^0.8.24;
          uint256 constant DELAY = 3600;
        `,
      },
      {
        path: "src/User.sol",
        content: `
          pragma solidity ^0.8.24;
          import "./Long.sol";
          contract User {
            uint256 public start;
            function go() external view returns (bool) {
              return block.number - start >= DELAY;
            }
          }
        `,
      },
    ]);

    const dur = res.findings.find((f) => f.rule === "block-duration-check");
    expect(dur?.timing?.blocks).toBe("3,600");
    expect(dur?.timing?.before).toBe("2 hours");
    expect(dur?.timing?.after).toBe("12 minutes");
  });

  it("tracks stored deadlines across inherited contracts in separate files", () => {
    const res = scanSources([
      {
        path: "src/BaseLock.sol",
        content: `
          pragma solidity ^0.8.24;
          contract BaseLock {
            uint256 internal constant LOCK_WINDOW = 1800;
            mapping(address => uint256) public readyAt;
            function _startLock(address user) internal {
              readyAt[user] = block.number + LOCK_WINDOW;
            }
          }
        `,
      },
      {
        path: "src/ChildLock.sol",
        content: `
          pragma solidity ^0.8.24;
          import "./BaseLock.sol";
          contract ChildLock is BaseLock {
            function release() external view returns (bool) {
              return block.number >= readyAt[msg.sender];
            }
          }
        `,
      },
    ]);

    const check = res.findings.find((f) => f.file === "src/ChildLock.sol" && f.rule === "block-deadline-check");
    expect(check).toBeDefined();
    expect(check?.timing?.blocks).toBe("1,800");
    expect(check?.timing?.before).toBe("60 minutes");
    expect(check?.timing?.after).toBe("6 minutes");
    expect(check?.related?.some((r) => r.file === "src/BaseLock.sol")).toBe(true);
  });

  it("respects inherited timestamp clock() overrides and catches transitive Governor inheritance", () => {
    const res = scanSources([
      {
        path: "src/TimestampGovBase.sol",
        content: `
          pragma solidity ^0.8.24;
          abstract contract TimestampGovBase is Governor {
            function clock() public view virtual override returns (uint48) {
              return uint48(block.timestamp);
            }
          }
        `,
      },
      {
        path: "src/SafeGov.sol",
        content: `
          pragma solidity ^0.8.24;
          import "./TimestampGovBase.sol";
          contract SafeGov is TimestampGovBase {}
        `,
      },
      {
        path: "src/BlockGovBase.sol",
        content: `
          pragma solidity ^0.8.24;
          abstract contract BlockGovBase is Governor {}
        `,
      },
      {
        path: "src/RiskyGov.sol",
        content: `
          pragma solidity ^0.8.24;
          import "./BlockGovBase.sol";
          contract RiskyGov is BlockGovBase {}
        `,
      },
    ]);

    expect(res.findings.filter((f) => f.file === "src/SafeGov.sol" && f.rule === "governor-block-clock")).toHaveLength(0);
    expect(res.findings.filter((f) => f.file === "src/RiskyGov.sol" && f.rule === "governor-block-clock")).toHaveLength(1);
  });
});

describe("Foundry project auto-detection", () => {
  it("parses foundry.toml and remappings.txt", () => {
    const parsed = parseFoundryToml(`
      [profile.default]
      src = "contracts"
      out = "artifacts"
      cache_path = "forge-cache"
      libs = ["lib", "vendor"]
      remappings = [
        "@oz/=lib/oz/contracts/",
        "@timing/=lib/timing/src/"
      ]
    `);
    expect(parsed.src).toBe("contracts");
    expect(parsed.out).toBe("artifacts");
    expect(parsed.cachePath).toBe("forge-cache");
    expect(parsed.libs).toEqual(["lib", "vendor"]);
    expect(parsed.remappings).toHaveLength(2);

    const txt = parseRemappingsTxt(`
      # comment
      @timing/=lib/custom-timing/
      forge-std/=lib/forge-std/src/
    `);
    expect(txt).toHaveLength(2);
    expect(txt[0]).toEqual({ prefix: "@timing/", target: "lib/custom-timing/" });
  });

  it("auto-detects src dir, skips lib/out/cache, and resolves remapped imports from disk", () => {
    const dir = makeTempDir("denim-foundry-");
    mkdirSync(join(dir, "contracts"), { recursive: true });
    mkdirSync(join(dir, "lib", "timing", "src"), { recursive: true });
    mkdirSync(join(dir, "out"), { recursive: true });
    mkdirSync(join(dir, "cache"), { recursive: true });
    mkdirSync(join(dir, "test"), { recursive: true });

    writeFileSync(
      join(dir, "foundry.toml"),
      `[profile.default]
src = "contracts"
out = "out"
cache_path = "cache"
libs = ["lib"]
remappings = ["@timing/=lib/timing/src/"]
`,
    );
    writeFileSync(
      join(dir, "lib", "timing", "src", "Delays.sol"),
      `pragma solidity ^0.8.24;
contract BaseDelay {
  uint256 internal constant COOLDOWN = 600;
  uint256 public unlockBlock;
  function _lock() internal {
    unlockBlock = block.number + COOLDOWN;
  }
}
`,
    );
    writeFileSync(
      join(dir, "contracts", "Staking.sol"),
      `pragma solidity ^0.8.24;
import "@timing/Delays.sol";
contract Staking is BaseDelay {
  function withdraw() external view returns (bool) {
    return block.number >= unlockBlock;
  }
}
`,
    );
    // Should be skipped by Foundry auto-detection
    writeFileSync(
      join(dir, "test", "Staking.t.sol"),
      `pragma solidity ^0.8.24;
contract StakingTest {
  function f(uint256 s) external view returns (bool) { return block.number - s > 10; }
}
`,
    );
    writeFileSync(join(dir, "out", "Ignored.sol"), "pragma solidity ^0.8.24; contract Ignored {}");

    const cfg = loadFoundryConfig(dir);
    expect(cfg?.src).toBe("contracts");

    const autoFiles = listFiles([dir]);
    expect(autoFiles).toHaveLength(1);
    expect(autoFiles[0].endsWith("contracts/Staking.sol")).toBe(true);

    const res = scanPaths([dir]);
    expect(res.filesScanned).toHaveLength(1);
    const check = res.findings.find((f) => f.rule === "block-deadline-check");
    expect(check).toBeDefined();
    expect(check?.timing?.blocks).toBe("600");
    expect(check?.timing?.before).toBe("20 minutes");
    expect(check?.timing?.after).toBe("2 minutes");
    // lib/ file was resolved for symbols/constants but NOT reported as a scanned file
    expect(res.findings.every((f) => !f.file.includes("lib/timing"))).toBe(true);

    // Explicit subpath scans test/ directly
    const testSub = scanPaths([join(dir, "test")]);
    expect(testSub.filesScanned).toHaveLength(1);
    expect(testSub.findings.some((f) => f.rule === "block-duration-check")).toBe(true);

    // foundryAuto: false scans both contracts/ and test/ (still skipping lib/ and out/)
    const allFiles = listFiles([dir], { foundryAuto: false, offchain: false });
    expect(allFiles).toHaveLength(2);
  });
});

describe("markdown report format", () => {
  it("renders a summary table and details section with timing and related lines", () => {
    const res = scanSources([
      {
        path: "src/Base.sol",
        content: `
          pragma solidity ^0.8.24;
          contract Base {
            uint256 public unlockBlock;
            function lock() external { unlockBlock = block.number + 300; }
          }
        `,
      },
      {
        path: "src/Child.sol",
        content: `
          pragma solidity ^0.8.24;
          import "./Base.sol";
          contract Child is Base {
            function ready() external view returns (bool) { return block.number >= unlockBlock; }
          }
        `,
      },
    ]);

    const md = formatMarkdown(res, { target: "src" });
    expect(md).toContain("# denim-lint report");
    expect(md).toContain("| Severity | Rule | Location | Denim timing | Fix |");
    expect(md).toContain("300 blocks: 10 minutes -> 60 seconds");
    expect(md).toContain("`src/Child.sol:");
    expect(md).toContain("**Related:** `src/Base.sol:");
  });

  it("renders clean output when there are no findings", () => {
    const md = formatMarkdown({ findings: [], filesScanned: ["src/Safe.sol"], parseProblems: [] }, { target: "src/Safe.sol" });
    expect(md).toContain("No findings in 1 file(s).");
    expect(md).not.toContain("## Summary");
  });
});

describe("real-world false positive regressions", () => {
  it("treats delta > 0 as same-block-guard rather than block-duration-check", () => {
    const res = scanSources([
      {
        path: "src/Meter.sol",
        content: `
          pragma solidity ^0.8.24;
          contract Meter {
            uint64 public prevBlock;
            function step() external {
              uint256 blockDiff = block.number - prevBlock;
              if (blockDiff > 0) {
                prevBlock = uint64(block.number);
              }
            }
          }
        `,
      },
    ]);
    expect(res.findings.filter((f) => f.rule === "block-duration-check")).toHaveLength(0);
    expect(res.findings.filter((f) => f.rule === "block-clock-cast")).toHaveLength(0);
    expect(res.findings.some((f) => f.rule === "same-block-guard")).toBe(true);
  });

  it("treats block.number - 1 snapshot lookups as block-height-ordering", () => {
    const res = scanSources([
      {
        path: "src/VotesView.sol",
        content: `
          pragma solidity ^0.8.24;
          interface IV { function getPriorVotes(address u, uint256 blk) external view returns (uint256); }
          contract VotesView {
            IV public token;
            uint256 public snapshotBlock;
            function check(address u) external returns (uint256) {
              snapshotBlock = block.number - 1;
              return token.getPriorVotes(u, block.number - 1);
            }
          }
        `,
      },
    ]);
    expect(res.findings.filter((f) => f.severity === "high" || f.severity === "medium")).toHaveLength(0);
    expect(res.findings.some((f) => f.rule === "block-height-ordering")).toBe(true);
  });

  it("skips broken symlinks during directory traversal", () => {
    const dir = makeTempDir("denim-symlink-");
    writeFileSync(join(dir, "Ok.sol"), "pragma solidity ^0.8.24; contract Ok {}");
    symlinkSync(join(dir, "does-not-exist.json"), join(dir, "broken.json"));
    const files = listFiles([dir]);
    expect(files).toHaveLength(1);
    expect(files[0].endsWith("Ok.sol")).toBe(true);
  });
});
