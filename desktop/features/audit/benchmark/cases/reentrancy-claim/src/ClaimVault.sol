// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract ClaimVault {
    mapping(address => uint256) public balances;

    function deposit() external payable {
        balances[msg.sender] += msg.value;
    }

    function claim() external {
        uint256 amount = balances[msg.sender];
        require(amount > 0, "nothing to claim");
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "transfer failed");
        balances[msg.sender] = 0;
    }
}
