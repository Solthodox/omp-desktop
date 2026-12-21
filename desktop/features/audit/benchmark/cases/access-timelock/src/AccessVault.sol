// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract AccessVault {
    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    address public owner;
    address public timelock;
    uint256 public feeBps;
    mapping(address => bool) public hasRole;

    constructor(address _timelock, address _admin) {
        owner = msg.sender;
        timelock = _timelock;
        hasRole[_admin] = true;
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    function grantRole(address account) external onlyOwner {
        hasRole[account] = true;
    }

    function setFee(uint256 newFeeBps) external {
        require(hasRole[msg.sender], "missing ADMIN_ROLE");
        require(newFeeBps <= 1000, "fee too high");
        feeBps = newFeeBps;
    }
}
