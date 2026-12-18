pragma solidity ^0.8.20;
import "@openzeppelin/contracts/governance/Governor.sol";

abstract contract MyGov is Governor {
    function votingDelay() public view override returns (uint256) { return 7200; }
    function votingPeriod() public view override returns (uint256) { return 50400; }
}

abstract contract TimeGov is Governor {
    function clock() public view override returns (uint48) { return uint48(block.timestamp); }
    function CLOCK_MODE() public view override returns (string memory) { return "mode=timestamp"; }
}

contract VotesToken {
    function clock() public view returns (uint48) { return uint48(block.number); }
}

contract Snap {
    struct Checkpoint { uint256 fromBlock; uint256 votes; }
    mapping(address => Checkpoint[]) ckpts;
    mapping(uint256 => address) public proposerAt;
    uint256 public startBlock;
    uint256 public endBlock;
    address public owner;

    constructor() { startBlock = block.number; owner = msg.sender; }

    function votes(address a, uint256 blockNumber) external view returns (uint256) {
        require(blockNumber < block.number, "future");
        return ckpts[a].length;
    }

    function active() external view returns (bool) {
        return block.number >= startBlock && block.number <= endBlock;
    }

    function setProposer() external {
        proposerAt[block.number] = msg.sender;
    }

    function deadlinePassed(uint256 deadline) external view returns (bool) {
        return block.timestamp > deadline;
    }

    function hist(uint256 b) external view returns (bytes32 h) {
        h = IHistory(0x0000F90827F1C53a10cb7A02335B175320002935).get(b);
    }

    function twap(IPool p) external view returns (int56[] memory a, uint160[] memory b) {
        uint32[] memory s = new uint32[](2);
        s[0] = 1800; s[1] = 0;
        return p.observe(s);
    }

    function asmNum() external view returns (uint256 n) {
        assembly { n := number() }
    }
}
