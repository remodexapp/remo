// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

interface IAsset {
    function decimals() external view returns (uint8);
    function balanceOf(address user) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

interface IRiskToken is IAsset {
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IStockPrivateRisk {
    function owner() external view returns (address);
    function checkPrivateOrder(address stock, address agent, bool buy, uint64 lots, uint64 limitPrice, uint64 version)
        external
        view;
    function authorizePrivateOrder(
        address stock,
        address agent,
        bool buy,
        uint64 lots,
        uint64 filled,
        uint64 limitPrice,
        uint64 price,
        uint64 version
    ) external;
}
