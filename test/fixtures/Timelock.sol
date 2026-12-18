// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

uint256 constant BLOCKS_PER_DAY = 43_200;

contract Timelock {
    uint256 public constant COOLDOWN_BLOCKS = 300;
    uint256 public constant DELAY = 2 * BLOCKS_PER_DAY;

    mapping(address => uint256) public lastClaim;
    mapping(address => uint256) public unlockBlock;
    uint256 public rewardPerBlock = 1e18;
    uint256 public lastBlock;
    uint256 public acc;

    function claim() external {
        require(block.number - lastClaim[msg.sender] >= COOLDOWN_BLOCKS, "cooldown");
        lastClaim[msg.sender] = block.number;
    }

    function lock() external {
        unlockBlock[msg.sender] = block.number + DELAY;
    }

    function withdraw() external {
        require(block.number >= unlockBlock[msg.sender], "locked");
        uint256 end = unlockBlock[msg.sender];
        require(end <= block.number, "locked");
    }

    function accrue() external {
        uint256 elapsed = block.number - lastBlock;
        acc += elapsed * rewardPerBlock;
        lastBlock = block.number;
    }

    function epoch() external view returns (uint256) {
        return block.number / BLOCKS_PER_DAY;
    }

    function aliasCheck() external view returns (bool) {
        uint256 current = block.number;
        return current - lastBlock > 10;
    }

    function prevHash(uint256 n) external view returns (bytes32) {
        return blockhash(n);
    }

    function same(address a) external view returns (bool) {
        return lastClaim[a] == block.number;
    }
}
