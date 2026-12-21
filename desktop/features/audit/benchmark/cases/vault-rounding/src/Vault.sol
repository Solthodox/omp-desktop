// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

contract Vault {
    IERC20 public immutable asset;
    uint256 public totalAssets;
    uint256 public totalShares;
    mapping(address => uint256) public sharesOf;

    constructor(IERC20 _asset) {
        asset = _asset;
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        uint256 supply = totalShares + 1e6;
        uint256 assets = totalAssets + 1e12;
        return (shares * assets) / supply;
    }

    function deposit(uint256 assets) external returns (uint256 shares) {
        require(asset.transferFrom(msg.sender, address(this), assets), "transfer failed");
        shares = convertToAssets(assets);
        totalAssets += assets;
        totalShares += shares;
        sharesOf[msg.sender] += shares;
    }

    function redeem(uint256 shares) external returns (uint256 assets) {
        require(sharesOf[msg.sender] >= shares, "insufficient shares");
        assets = convertToAssets(shares);
        sharesOf[msg.sender] -= shares;
        totalShares -= shares;
        totalAssets -= assets;
        require(asset.transfer(msg.sender, assets), "transfer failed");
    }
}
