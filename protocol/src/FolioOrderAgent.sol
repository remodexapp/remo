// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {GuardedFolioBatchMarket} from "./GuardedFolioBatchMarket.sol";

contract FolioOrderAgent {
    enum State { None, Queued, Submitted, Cancelled }

    struct Instruction {
        address owner;
        bool buy;
        uint64 lots;
        uint64 limitPrice;
        uint64 version;
        uint64 expiry;
        State state;
        uint64 epoch;
        uint64 orderId;
    }

    GuardedFolioBatchMarket public immutable market;
    uint256 public nextId = 1;
    mapping(uint256 => Instruction) public instructions;
    mapping(address => uint256) public latestInstruction;

    error InvalidMarket();
    error InvalidInstruction();
    error InstructionChanged();
    error ExistingInstruction();
    error NotOwner();
    error NotQueued();
    error MandateChanged();
    error InsufficientFunding();
    error OutsidePriceBand();

    event Queued(uint256 indexed id, address indexed owner);
    event Cancelled(uint256 indexed id);
    event Submitted(uint256 indexed id, uint64 indexed epoch, uint64 orderId);

    constructor(GuardedFolioBatchMarket market_) {
        if (address(market_).code.length == 0) revert InvalidMarket();
        market = market_;
    }

    function queue(uint256 previous, uint64 version, bool buy, uint64 lots, uint64 limitPrice)
        external returns (uint256 id)
    {
        if (previous != latestInstruction[msg.sender]) revert InstructionChanged();
        if (lots == 0 || limitPrice == 0) revert InvalidInstruction();
        uint64 expiry = _checkFunding(version, buy, lots, limitPrice);
        Instruction storage old = instructions[previous];
        if (old.state == State.Queued && old.version == version && old.expiry > block.timestamp) revert ExistingInstruction();
        if (old.state == State.Queued) {
            old.state = State.Cancelled;
            emit Cancelled(previous);
        }
        id = nextId++;
        instructions[id] = Instruction(msg.sender, buy, lots, limitPrice, version, expiry, State.Queued, 0, 0);
        latestInstruction[msg.sender] = id;
        emit Queued(id, msg.sender);
    }

    function _checkFunding(uint64 version, bool buy, uint64 lots, uint64 limitPrice) private view returns (uint64) {
        (uint64 current, bool side, uint64 expiry, uint128 perOrder, uint128 total, uint128 spent, uint128 reserved) =
            market.mandateOf(msg.sender, address(this));
        if (version != current || buy != side || expiry <= block.timestamp) revert MandateChanged();
        uint256 spend = buy ? uint256(lots) * limitPrice : lots;
        (uint256 stock, uint256 cash,,) = market.balanceOf(msg.sender);
        if (spend > perOrder || spend + spent + reserved > total || (buy ? cash < spend : stock < uint256(lots) * 1e18)) {
            revert InsufficientFunding();
        }
        return expiry;
    }

    function cancel(uint256 id) external {
        Instruction storage task = instructions[id];
        if (task.owner != msg.sender) revert NotOwner();
        if (task.state != State.Queued) revert NotQueued();
        task.state = State.Cancelled;
        emit Cancelled(id);
    }

    function execute(uint256 id) external returns (uint64 epoch, uint64 orderId) {
        Instruction storage task = instructions[id];
        if (task.state != State.Queued) revert NotQueued();
        if (block.timestamp >= task.expiry) revert MandateChanged();
        (uint64 floor, uint64 ceiling) = market.oraclePriceBand();
        if (floor > ceiling || (task.buy ? task.limitPrice < floor : task.limitPrice > ceiling)) revert OutsidePriceBand();
        task.state = State.Submitted;
        epoch = market.epoch();
        orderId = market.submitOrder(epoch, task.version, task.owner, task.buy, task.lots, task.limitPrice);
        task.epoch = epoch;
        task.orderId = orderId;
        emit Submitted(id, epoch, orderId);
    }
}
