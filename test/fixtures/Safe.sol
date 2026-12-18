// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Uses timestamps everywhere, so Denim does not change any duration here.
contract SafeTimelock {
    uint256 public constant COOLDOWN = 10 minutes;

    mapping(address => uint256) public lastClaim;
    mapping(address => uint256) public unlockAt;
    mapping(uint256 => bytes32) public rootAtBlock;

    function claim() external {
        require(block.timestamp - lastClaim[msg.sender] >= COOLDOWN, "cooldown");
        lastClaim[msg.sender] = block.timestamp;
    }

    function lock(uint256 duration) external {
        unlockAt[msg.sender] = block.timestamp + duration;
    }

    function withdraw() external view {
        require(block.timestamp >= unlockAt[msg.sender], "locked");
    }

    function snapshot(uint256 snapshotBlock) external view returns (bool) {
        return snapshotBlock < block.number;
    }

    function record() external {
        rootAtBlock[block.number] = keccak256("x");
    }

    // denim-lint-disable-next-line blockhash-window
    function oldHash(uint256 n) external view returns (bytes32) {
        return blockhash(n);
    }
}

// denim-lint-disable-file
contract Ignored {
    function f(uint256 start) external view returns (bool) {
        return block.number - start > 100;
    }
}
