// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IAsset} from "./FolioBatchMarket.sol";
import {IUsdFeed} from "./GuardedFolioBatchMarket.sol";
import {IStockControls, IStockRegistry, ICashControls} from "./RobinhoodStockMarket.sol";

interface IFolioPrivateRisk {
    function owner() external view returns (address);
    function checkPrivateOrder(address agent, bool buy, uint64 lots, uint64 limitPrice, uint64 version) external view;
    function authorizePrivateOrder(
        address agent,
        bool buy,
        uint64 lots,
        uint64 filled,
        uint64 limitPrice,
        uint64 price,
        uint64 version
    ) external;
}

contract FolioPrivateMarket {
    struct Order {
        address owner;
        address agent;
        bool buy;
        uint64 lots;
        uint64 limitPrice;
        uint64 version;
        uint64 nonce;
        uint64 expiry;
        bytes32 batchId;
    }

    struct SignedOrder {
        Order order;
        bytes signature;
    }

    struct Balance {
        uint256 baseFree;
        uint256 quoteFree;
        uint256 baseLocked;
        uint256 quoteLocked;
    }

    struct Mandate {
        uint64 version;
        bool buy;
        uint64 expiry;
        uint128 maxOrderSpend;
        uint128 totalSpend;
        uint128 spent;
        uint128 reserved;
    }

    struct Execution {
        uint64 price;
        uint64 volume;
        uint64[] fills;
        bytes32[] hashes;
    }
    IAsset public immutable base;
    IAsset public immutable quote;
    IUsdFeed public immutable baseUsdFeed;
    IUsdFeed public immutable quoteUsdFeed;
    uint32 public immutable baseMaxAge;
    uint32 public immutable quoteMaxAge;
    uint16 public immutable maxDeviationBps;
    address public immutable operator;
    uint256 public baseLiability;
    uint256 public quoteLiability;
    uint256 constant LOT = 1e18;
    uint256 constant MAX_ORDERS = 32;
    bytes32 constant ORDER_TYPE = keccak256(
        "Order(address owner,address agent,bool buy,uint64 lots,uint64 limitPrice,uint64 version,uint64 nonce,uint64 expiry,bytes32 batchId)"
    );
    bytes32 constant BATCH_TYPE = keccak256("BatchAuthorization(bytes32 batchId,bytes32 ordersHash)");
    bytes32 constant DOMAIN_TYPE =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    mapping(address => Balance) public balanceOf;
    mapping(address => mapping(address => Mandate)) public mandateOf;
    mapping(address => bool) public riskAccount;
    mapping(bytes32 => bool) public usedBatch;
    mapping(address => mapping(address => mapping(uint64 => mapping(uint64 => bool)))) public usedNonce;
    bool private entered;

    error InvalidConfig();
    error InvalidOrder();
    error Unauthorized();
    error CapExceeded();
    error InsufficientBalance();
    error OracleUnavailable();
    error TransferFailed();
    error AlreadyUsed();
    event Deposited(address indexed owner, bool isBase, uint256 amount);
    event Withdrawn(address indexed owner, bool isBase, uint256 amount);
    event MandateSet(
        address indexed owner,
        address indexed agent,
        uint64 version,
        bool buy,
        uint64 expiry,
        uint128 perOrder,
        uint128 total
    );
    event MandateRevoked(address indexed owner, address indexed agent, uint64 version);
    event IntentCancelled(address indexed owner, address indexed agent, uint64 version, uint64 nonce);
    event PrivateOrder(
        bytes32 indexed batchId,
        bytes32 indexed digest,
        address indexed owner,
        address agent,
        bool buy,
        uint64 lots,
        uint64 filled,
        uint64 price
    );
    event PrivateBatch(bytes32 indexed batchId, uint64 price, uint64 matchedLots, uint16 orders);

    constructor(
        address operator_,
        address stock,
        address cash,
        address stockFeed,
        address cashFeed,
        uint32 stockAge,
        uint32 cashAge,
        uint16 band
    ) {
        if (
            operator_ == address(0) || stock == cash || stockFeed == cashFeed || stockFeed.code.length == 0
                || cashFeed.code.length == 0 || stockAge == 0 || cashAge == 0 || band >= 10000
                || IAsset(stock).decimals() != 18 || IAsset(cash).decimals() != 6
        ) revert InvalidConfig();
        operator = operator_;
        base = IAsset(stock);
        quote = IAsset(cash);
        baseUsdFeed = IUsdFeed(stockFeed);
        quoteUsdFeed = IUsdFeed(cashFeed);
        baseMaxAge = stockAge;
        quoteMaxAge = cashAge;
        maxDeviationBps = band;
    }
    modifier locked() {
        if (entered) revert Unauthorized();
        entered = true;
        _;
        entered = false;
    }

    function deposit(bool isBase, uint256 amount) external locked {
        IAsset token = isBase ? base : quote;
        uint256 before_ = token.balanceOf(address(this));
        if (
            amount == 0 || before_ < (isBase ? baseLiability : quoteLiability)
                || !token.transferFrom(msg.sender, address(this), amount)
                || token.balanceOf(address(this)) != before_ + amount
        ) revert TransferFailed();
        if (isBase) {
            balanceOf[msg.sender].baseFree += amount;
            baseLiability += amount;
        } else {
            balanceOf[msg.sender].quoteFree += amount;
            quoteLiability += amount;
        }
        emit Deposited(msg.sender, isBase, amount);
    }

    function withdraw(bool isBase, uint256 amount) external locked {
        IAsset token = isBase ? base : quote;
        uint256 before_ = token.balanceOf(address(this));
        uint256 receiver = token.balanceOf(msg.sender);
        if (amount == 0 || before_ < (isBase ? baseLiability : quoteLiability)) revert TransferFailed();
        if (isBase) {
            balanceOf[msg.sender].baseFree -= amount;
            baseLiability -= amount;
        } else {
            balanceOf[msg.sender].quoteFree -= amount;
            quoteLiability -= amount;
        }
        if (
            !token.transfer(msg.sender, amount) || token.balanceOf(address(this)) != before_ - amount
                || token.balanceOf(msg.sender) != receiver + amount
        ) revert TransferFailed();
        emit Withdrawn(msg.sender, isBase, amount);
    }

    function riskSettlementVersion() external pure returns (bytes32) {
        return keccak256("FolioPrivateRisk/1");
    }

    function registerRiskAccount() external locked {
        riskAccount[msg.sender] = true;
    }

    function setMandate(address agent, bool buy, uint64 expiry, uint128 perOrder, uint128 total) external locked {
        if (
            riskAccount[msg.sender] || agent == address(0) || agent == msg.sender || expiry <= block.timestamp
                || perOrder == 0 || total < perOrder
        ) revert InvalidConfig();
        uint64 v = mandateOf[msg.sender][agent].version + 1;
        mandateOf[msg.sender][agent] = Mandate(v, buy, expiry, perOrder, total, 0, 0);
        emit MandateSet(msg.sender, agent, v, buy, expiry, perOrder, total);
    }

    function revokeMandate(address agent) external locked {
        uint64 v = mandateOf[msg.sender][agent].version + 1;
        delete mandateOf[msg.sender][agent];
        mandateOf[msg.sender][agent].version = v;
        emit MandateRevoked(msg.sender, agent, v);
    }

    function cancelIntent(address owner, address agent, uint64 version, uint64 nonce) external locked {
        if (
            msg.sender != owner && msg.sender != agent
                && !(riskAccount[owner] && msg.sender == IFolioPrivateRisk(owner).owner())
        ) revert Unauthorized();
        usedNonce[owner][agent][version][nonce] = true;
        emit IntentCancelled(owner, agent, version, nonce);
    }

    function _digest(bytes32 structHash) private view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPE, keccak256("Folio Private Market"), keccak256("1"), block.chainid, address(this))
        );
        return keccak256(abi.encodePacked(hex"1901", domain, structHash));
    }

    function orderHash(Order calldata o) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(ORDER_TYPE, o)));
    }

    function batchAuthorizationHash(bytes32 id, SignedOrder[] calldata entries) public view returns (bytes32) {
        return _digest(keccak256(abi.encode(BATCH_TYPE, id, keccak256(abi.encode(entries)))));
    }

    function _feed(IUsdFeed feed, uint32 age) private view returns (uint256) {
        (uint80 round, int256 value, uint256 start, uint256 update, uint80 answered) = feed.latestRoundData();
        uint8 decimals = feed.decimals();
        if (
            value <= 0 || round == 0 || answered < round || start == 0 || update < start || update > block.timestamp
                || block.timestamp - update > age || decimals > 18
        ) revert OracleUnavailable();
        return uint256(value) * 10 ** (18 - decimals);
    }

    function _ratio() private view returns (uint256, uint256) {
        if (IPrivateStock(address(base)).oraclePaused()) revert OracleUnavailable();
        return (_feed(baseUsdFeed, baseMaxAge) * 1e6, _feed(quoteUsdFeed, quoteMaxAge));
    }

    function referencePrice() external view returns (uint256) {
        (uint256 a, uint256 b) = _ratio();
        return a / b;
    }

    function oraclePriceBand() public view returns (uint64 lo, uint64 hi) {
        (uint256 a, uint256 b) = _ratio();
        uint256 denominator = b * 10000;
        uint256 min = (a * (10000 - maxDeviationBps) - 1) / denominator + 1;
        uint256 max = a * (10000 + uint256(maxDeviationBps)) / denominator;
        if (min > max || max > type(uint64).max) revert OracleUnavailable();
        return (uint64(min), uint64(max));
    }

    function _allowed(address who) private view returns (bool) {
        address registry = IStockControls(address(base)).ACCESS_CONTROLLED_REGISTRY();
        return !IStockRegistry(registry).isBlocked(who) && !ICashControls(address(quote)).isFrozen(who);
    }

    function _healthy() private view {
        if (
            IStockControls(address(base)).paused() || ICashControls(address(quote)).paused() || !_allowed(address(this))
                || base.balanceOf(address(this)) < baseLiability || quote.balanceOf(address(this)) < quoteLiability
        ) revert Unauthorized();
    }

    function _verifySigner(address expected, bytes32 digest, bytes calldata sig) private pure {
        if (sig.length != 65) revert Unauthorized();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly ("memory-safe") {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (
            uint256(s) > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0 || (v != 27 && v != 28)
                || ecrecover(digest, v, r, s) != expected
        ) revert Unauthorized();
    }

    function _check(Order calldata o, bytes calldata sig) private view returns (bytes32 digest) {
        if (
            o.owner == address(0) || o.agent == address(0) || o.lots == 0 || o.limitPrice == 0
                || o.expiry <= block.timestamp || o.batchId == 0 || sig.length != 65
        ) revert InvalidOrder();
        if (usedBatch[o.batchId] || usedNonce[o.owner][o.agent][o.version][o.nonce]) revert AlreadyUsed();
        digest = orderHash(o);
        _verifySigner(o.agent, digest, sig);
        if (!_allowed(o.owner) || !_allowed(o.agent)) revert Unauthorized();
        uint128 cost = o.buy ? uint128(o.lots) * o.limitPrice : o.lots;
        if (riskAccount[o.owner]) {
            IFolioPrivateRisk risk = IFolioPrivateRisk(o.owner);
            if (!_allowed(risk.owner())) revert Unauthorized();
            risk.checkPrivateOrder(o.agent, o.buy, o.lots, o.limitPrice, o.version);
        } else {
            Mandate storage m = mandateOf[o.owner][o.agent];
            if (m.version != o.version || m.buy != o.buy || m.expiry <= block.timestamp) revert Unauthorized();
            if (cost > m.maxOrderSpend || uint256(m.spent) + cost > m.totalSpend) revert CapExceeded();
        }
        Balance storage funds = balanceOf[o.owner];
        if (o.buy ? funds.quoteFree < cost : funds.baseFree < uint256(o.lots) * LOT) revert InsufficientBalance();
    }

    function checkOrder(Order calldata o, bytes calldata sig) external view returns (bytes32) {
        _healthy();
        oraclePriceBand();
        return _check(o, sig);
    }

    function _volume(SignedOrder[] calldata entries, uint64 p) private pure returns (uint256) {
        uint256 buys;
        uint256 sells;
        for (uint256 i; i < entries.length; ++i) {
            Order calldata o = entries[i].order;
            if (o.buy && o.limitPrice >= p) buys += o.lots;
            if (!o.buy && o.limitPrice <= p) sells += o.lots;
        }
        return buys < sells ? buys : sells;
    }

    function _fillSide(SignedOrder[] calldata entries, bool buy, Execution memory e) private pure {
        uint256 remaining = e.volume;
        while (remaining != 0) {
            uint256 best = entries.length;
            for (uint256 i; i < entries.length; ++i) {
                Order calldata o = entries[i].order;
                if (o.buy != buy || e.fills[i] != 0 || (buy ? o.limitPrice < e.price : o.limitPrice > e.price)) {
                    continue;
                }
                if (best == entries.length) {
                    best = i;
                    continue;
                }
                uint64 other = entries[best].order.limitPrice;
                if (
                    (buy ? o.limitPrice > other : o.limitPrice < other)
                        || (o.limitPrice == other && e.hashes[i] < e.hashes[best])
                ) best = i;
            }
            uint64 available = entries[best].order.lots;
            e.fills[best] = remaining < available ? uint64(remaining) : available;
            remaining -= e.fills[best];
        }
    }

    function _apply(Order calldata o, uint64 fill, uint64 price) private {
        if (fill == 0) return;
        uint128 cash = uint128(fill) * price;
        uint256 stock = uint256(fill) * LOT;
        if (riskAccount[o.owner]) {
            IFolioPrivateRisk(o.owner)
                .authorizePrivateOrder(o.agent, o.buy, o.lots, fill, o.limitPrice, price, o.version);
        } else {
            Mandate storage m = mandateOf[o.owner][o.agent];
            uint128 charge = o.buy ? cash : fill;
            if (uint256(m.spent) + charge > m.totalSpend) revert CapExceeded();
            m.spent += charge;
        }
        Balance storage b = balanceOf[o.owner];
        if (o.buy) {
            b.quoteFree -= cash;
            b.baseFree += stock;
        } else {
            b.baseFree -= stock;
            b.quoteFree += cash;
        }
    }

    function executeBatch(bytes32 id, SignedOrder[] calldata entries) external locked {
        if (msg.sender != operator) revert Unauthorized();
        _executeBatch(id, entries);
    }

    /// @notice Any gas payer can carry an exact batch authorized by this venue's operator.
    function executeAuthorizedBatch(bytes32 id, SignedOrder[] calldata entries, bytes calldata operatorSignature)
        external
        locked
    {
        _verifySigner(operator, batchAuthorizationHash(id, entries), operatorSignature);
        _executeBatch(id, entries);
    }

    function _executeBatch(bytes32 id, SignedOrder[] calldata entries) private {
        if (id == 0 || usedBatch[id] || entries.length == 0 || entries.length > MAX_ORDERS) revert InvalidOrder();
        _healthy();
        (uint64 lo, uint64 hi) = oraclePriceBand();
        Execution memory e;
        e.hashes = new bytes32[](entries.length);
        e.fills = new uint64[](entries.length);
        uint256 volume = _volume(entries, lo);
        uint64 price = lo;
        for (uint256 i; i < entries.length; ++i) {
            Order calldata o = entries[i].order;
            if (o.batchId != id) revert InvalidOrder();
            e.hashes[i] = _check(o, entries[i].signature);
            usedNonce[o.owner][o.agent][o.version][o.nonce] = true;
            if (!o.buy && o.limitPrice > lo && o.limitPrice <= hi) {
                uint256 at = _volume(entries, o.limitPrice);
                if (at > volume || (at == volume && o.limitPrice < price)) {
                    volume = at;
                    price = o.limitPrice;
                }
            }
        }
        if (volume > type(uint64).max) revert InvalidOrder();
        usedBatch[id] = true;
        e.volume = uint64(volume);
        e.price = volume == 0 ? 0 : price;
        _fillSide(entries, true, e);
        _fillSide(entries, false, e);
        for (uint256 i; i < entries.length; ++i) {
            Order calldata o = entries[i].order;
            _apply(o, e.fills[i], e.price);
            emit PrivateOrder(id, e.hashes[i], o.owner, o.agent, o.buy, o.lots, e.fills[i], e.price);
        }
        emit PrivateBatch(id, e.price, e.volume, uint16(entries.length));
    }
}

interface IPrivateStock {
    function oraclePaused() external view returns (bool);
}
