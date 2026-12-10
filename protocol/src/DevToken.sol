// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

/// @notice Unrestricted test fixture. Deployment and minting are confined to local Anvil.
contract DevToken {
    string public name;
    string public symbol;
    uint8 public immutable decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    event Transfer(address indexed from, address indexed to, uint256 amount);
    event Approval(address indexed owner, address indexed spender, uint256 amount);

    error LocalOnly();
    error ZeroAddress();

    constructor(string memory name_, string memory symbol_, uint8 decimals_) {
        if (block.chainid != 31337) revert LocalOnly();
        name = name_;
        symbol = symbol_;
        decimals = decimals_;
    }

    function faucet(uint256 amount) external {
        if (block.chainid != 31337) revert LocalOnly();
        totalSupply += amount;
        balanceOf[msg.sender] += amount;
        emit Transfer(address(0), msg.sender, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address recipient, uint256 amount) external returns (bool) {
        _move(msg.sender, recipient, amount);
        return true;
    }

    function transferFrom(address owner, address recipient, uint256 amount) external returns (bool) {
        uint256 available = allowance[owner][msg.sender];
        if (available != type(uint256).max) allowance[owner][msg.sender] = available - amount;
        _move(owner, recipient, amount);
        return true;
    }

    function _move(address owner, address recipient, uint256 amount) private {
        if (recipient == address(0)) revert ZeroAddress();
        balanceOf[owner] -= amount;
        balanceOf[recipient] += amount;
        emit Transfer(owner, recipient, amount);
    }
}
