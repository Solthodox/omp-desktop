// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

contract CleanVault {
    IERC20 public immutable asset;
    address public immutable owner;
    uint256 public totalAssets;
    uint256 public totalShares;
    mapping(address => uint256) public sharesOf;

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    constructor(IERC20 _asset) {
        asset = _asset;
        owner = msg.sender;
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        return (assets * (totalShares + 1)) / (totalAssets + 1);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return (shares * (totalAssets + 1)) / (totalShares + 1);
    }

    function deposit(uint256 assets) external returns (uint256 shares) {
        require(assets > 0, "zero assets");
        shares = convertToShares(assets);
        require(shares > 0, "zero shares");
        require(asset.transferFrom(msg.sender, address(this), assets), "transfer failed");
        totalAssets += assets;
        totalShares += shares;
        sharesOf[msg.sender] += shares;
    }

    function redeem(uint256 shares) external returns (uint256 assets) {
        require(shares > 0, "zero shares");
        require(sharesOf[msg.sender] >= shares, "insufficient shares");
        assets = convertToAssets(shares);
        require(assets <= totalAssets, "insufficient assets");
        sharesOf[msg.sender] -= shares;
        totalShares -= shares;
        totalAssets -= assets;
        require(asset.transfer(msg.sender, assets), "transfer failed");
    }

    function sweep(address to, uint256 amount) external onlyOwner {
        require(to != address(0), "zero recipient");
        require(amount <= asset.balanceOf(address(this)) - totalAssets, "cannot sweep vault assets");
        require(asset.transfer(to, amount), "transfer failed");
    }
}
