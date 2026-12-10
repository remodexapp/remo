// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IAsset} from "./FolioBatchMarket.sol";
import {IUsdFeed} from "./GuardedFolioBatchMarket.sol";
import {IStockControls, IStockRegistry, ICashControls} from "./RobinhoodStockMarket.sol";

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

/// @notice A single escrow for private stock auctions. Every order, balance and mandate is scoped to its stock.
contract FolioStockHub {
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

    struct MarketConfig {
        address stock;
        address stockFeed;
        address operator;
    }

    address public immutable owner;
    IAsset private immutable cash;
    IUsdFeed private immutable cashFeed;
    uint32 private constant STOCK_AGE = 3600;
    uint32 private constant CASH_AGE = 86400;
    uint16 private constant BAND = 100;
    mapping(address stock => address) public operator;
    mapping(address stock => IUsdFeed) public baseUsdFeed;
    mapping(address stock => uint256) public baseLiability;
    mapping(address stock => uint256) public quoteLiability;
    // All stock subledgers draw from the same physical cash balance.
    uint256 public totalQuoteLiability;
    uint256 constant LOT = 1e18;
    uint256 constant MAX_ORDERS = 32;
    bytes32 constant ORDER_TYPE = keccak256(
        "Order(address owner,address agent,bool buy,uint64 lots,uint64 limitPrice,uint64 version,uint64 nonce,uint64 expiry,bytes32 batchId)"
    );
    bytes32 constant BATCH_TYPE = keccak256("BatchAuthorization(bytes32 batchId,bytes32 ordersHash)");
    bytes32 constant DOMAIN_TYPE =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)");
    mapping(address stock => mapping(address => Balance)) public balanceOf;
    mapping(address stock => mapping(address => mapping(address => Mandate))) public mandateOf;
    mapping(address stock => mapping(address => bool)) public riskAccount;
    mapping(address stock => mapping(bytes32 => bool)) public usedBatch;
    mapping(address stock => mapping(address => mapping(address => mapping(uint64 => mapping(uint64 => bool))))) public
        usedNonce;
    bool private entered;

    error InvalidConfig();
    error InvalidOrder();
    error Unauthorized();
    error CapExceeded();
    error InsufficientBalance();
    error OracleUnavailable();
    error TransferFailed();
    error AlreadyUsed();
    event Deposited(address stock, address indexed owner, bool isBase, uint256 amount);
    event Withdrawn(address stock, address indexed owner, bool isBase, uint256 amount);
    event MandateSet(
        address stock,
        address indexed owner,
        address indexed agent,
        uint64 version,
        bool buy,
        uint64 expiry,
        uint128 perOrder,
        uint128 total
    );
    event MandateRevoked(address stock, address indexed owner, address indexed agent, uint64 version);
    event IntentCancelled(address stock, address indexed owner, address indexed agent, uint64 version, uint64 nonce);
    event PrivateOrder(
        address stock,
        bytes32 indexed batchId,
        bytes32 indexed digest,
        address indexed owner,
        address agent,
        bool buy,
        uint64 lots,
        uint64 filled,
        uint64 price
    );
    event PrivateBatch(address stock, bytes32 indexed batchId, uint64 price, uint64 matchedLots, uint16 orders);

    event MarketRegistered(address indexed stock, address stockFeed, address operator);

    constructor(address cash_, address cashFeed_, MarketConfig[] memory initial) {
        if (cash_.code.length == 0 || cashFeed_.code.length == 0 || IAsset(cash_).decimals() != 6) {
            revert InvalidConfig();
        }
        owner = msg.sender;
        cash = IAsset(cash_);
        cashFeed = IUsdFeed(cashFeed_);
        _register(initial);
    }

    function registerMarkets(MarketConfig[] calldata configs) external locked {
        if (msg.sender != owner) revert Unauthorized();
        _register(configs);
    }

    function _register(MarketConfig[] memory configs) private {
        for (uint256 i; i < configs.length; ++i) {
            MarketConfig memory config = configs[i];
            if (
                config.operator == address(0) || operator[config.stock] != address(0) || config.stock == address(cash)
                    || config.stock.code.length == 0 || config.stockFeed == address(cashFeed)
                    || config.stockFeed.code.length == 0 || IAsset(config.stock).decimals() != 18
            ) revert InvalidConfig();
            operator[config.stock] = config.operator;
            baseUsdFeed[config.stock] = IUsdFeed(config.stockFeed);
            emit MarketRegistered(config.stock, config.stockFeed, config.operator);
        }
    }

    modifier listed(address stock) {
        if (operator[stock] == address(0)) revert InvalidConfig();
        _;
    }

    function base(address stock) external view listed(stock) returns (IAsset) {
        return IAsset(stock);
    }

    function quote(address stock) external view listed(stock) returns (IAsset) {
        return cash;
    }

    function quoteUsdFeed(address stock) external view listed(stock) returns (IUsdFeed) {
        return cashFeed;
    }

    function baseMaxAge(address stock) external view listed(stock) returns (uint32) {
        return STOCK_AGE;
    }

    function quoteMaxAge(address stock) external view listed(stock) returns (uint32) {
        return CASH_AGE;
    }

    function maxDeviationBps(address stock) external view listed(stock) returns (uint16) {
        return BAND;
    }

    modifier locked() {
        if (entered) revert Unauthorized();
        entered = true;
        _;
        entered = false;
    }

    function deposit(address stock, bool isBase, uint256 amount) external listed(stock) locked {
        IAsset token = isBase ? IAsset(stock) : cash;
        uint256 before_ = token.balanceOf(address(this));
        if (
            amount == 0 || before_ < (isBase ? baseLiability[stock] : totalQuoteLiability)
                || !token.transferFrom(msg.sender, address(this), amount)
                || token.balanceOf(address(this)) != before_ + amount
        ) revert TransferFailed();
        if (isBase) {
            balanceOf[stock][msg.sender].baseFree += amount;
            baseLiability[stock] += amount;
        } else {
            balanceOf[stock][msg.sender].quoteFree += amount;
            quoteLiability[stock] += amount;
            totalQuoteLiability += amount;
        }
        emit Deposited(stock, msg.sender, isBase, amount);
    }

    function withdraw(address stock, bool isBase, uint256 amount) external listed(stock) locked {
        IAsset token = isBase ? IAsset(stock) : cash;
        uint256 before_ = token.balanceOf(address(this));
        uint256 receiver = token.balanceOf(msg.sender);
        if (amount == 0 || before_ < (isBase ? baseLiability[stock] : totalQuoteLiability)) revert TransferFailed();
        if (isBase) {
            balanceOf[stock][msg.sender].baseFree -= amount;
            baseLiability[stock] -= amount;
        } else {
            balanceOf[stock][msg.sender].quoteFree -= amount;
            quoteLiability[stock] -= amount;
            totalQuoteLiability -= amount;
        }
        if (
            !token.transfer(msg.sender, amount) || token.balanceOf(address(this)) != before_ - amount
                || token.balanceOf(msg.sender) != receiver + amount
        ) revert TransferFailed();
        emit Withdrawn(stock, msg.sender, isBase, amount);
    }

    function riskSettlementVersion(address stock) external view listed(stock) returns (bytes32) {
        return keccak256("FolioStockPrivateRisk/1");
    }

    function registerRiskAccount(address stock) external listed(stock) locked {
        riskAccount[stock][msg.sender] = true;
    }

    function setMandate(address stock, address agent, bool buy, uint64 expiry, uint128 perOrder, uint128 total)
        external
        listed(stock)
        locked
    {
        if (
            riskAccount[stock][msg.sender] || agent == address(0) || agent == msg.sender || expiry <= block.timestamp
                || perOrder == 0 || total < perOrder
        ) revert InvalidConfig();
        uint64 v = mandateOf[stock][msg.sender][agent].version + 1;
        mandateOf[stock][msg.sender][agent] = Mandate(v, buy, expiry, perOrder, total, 0, 0);
        emit MandateSet(stock, msg.sender, agent, v, buy, expiry, perOrder, total);
    }

    function revokeMandate(address stock, address agent) external listed(stock) locked {
        uint64 v = mandateOf[stock][msg.sender][agent].version + 1;
        delete mandateOf[stock][msg.sender][agent];
        mandateOf[stock][msg.sender][agent].version = v;
        emit MandateRevoked(stock, msg.sender, agent, v);
    }

    function cancelIntent(address stock, address principal, address agent, uint64 version, uint64 nonce)
        external
        listed(stock)
        locked
    {
        if (
            msg.sender != principal && msg.sender != agent
                && !(riskAccount[stock][principal] && msg.sender == IStockPrivateRisk(principal).owner())
        ) revert Unauthorized();
        usedNonce[stock][principal][agent][version][nonce] = true;
        emit IntentCancelled(stock, principal, agent, version, nonce);
    }

    function _digest(address stock, bytes32 structHash) private view listed(stock) returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(
                DOMAIN_TYPE,
                keccak256("Folio Private Market"),
                keccak256("1"),
                block.chainid,
                address(this),
                bytes32(uint256(uint160(stock)))
            )
        );
        return keccak256(abi.encodePacked(hex"1901", domain, structHash));
    }

    function orderHash(address stock, Order calldata o) public view returns (bytes32) {
        return _digest(stock, keccak256(abi.encode(ORDER_TYPE, o)));
    }

    function batchAuthorizationHash(address stock, bytes32 id, SignedOrder[] calldata entries)
        public
        view
        returns (bytes32)
    {
        return _digest(stock, keccak256(abi.encode(BATCH_TYPE, id, keccak256(abi.encode(entries)))));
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

    function _ratio(address stock) private view listed(stock) returns (uint256, uint256) {
        if (IHubStock(stock).oraclePaused()) revert OracleUnavailable();
        return (_feed(baseUsdFeed[stock], STOCK_AGE) * 1e6, _feed(cashFeed, CASH_AGE));
    }

    function referencePrice(address stock) external view returns (uint256) {
        (uint256 a, uint256 b) = _ratio(stock);
        return a / b;
    }

    function oraclePriceBand(address stock) public view returns (uint64 lo, uint64 hi) {
        (uint256 a, uint256 b) = _ratio(stock);
        uint256 denominator = b * 10000;
        uint256 min = (a * (10000 - BAND) - 1) / denominator + 1;
        uint256 max = a * (10000 + uint256(BAND)) / denominator;
        if (min > max || max > type(uint64).max) revert OracleUnavailable();
        return (uint64(min), uint64(max));
    }

    function _allowed(address stock, address who) private view returns (bool) {
        address registry = IStockControls(stock).ACCESS_CONTROLLED_REGISTRY();
        return !IStockRegistry(registry).isBlocked(who) && !ICashControls(address(cash)).isFrozen(who);
    }

    function _healthy(address stock) private view listed(stock) {
        if (
            IStockControls(stock).paused() || ICashControls(address(cash)).paused() || !_allowed(stock, address(this))
                || IAsset(stock).balanceOf(address(this)) < baseLiability[stock]
                || cash.balanceOf(address(this)) < totalQuoteLiability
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

    function _check(address stock, Order calldata o, bytes calldata sig) private view returns (bytes32 digest) {
        if (
            o.owner == address(0) || o.agent == address(0) || o.lots == 0 || o.limitPrice == 0
                || o.expiry <= block.timestamp || o.batchId == 0 || sig.length != 65
        ) revert InvalidOrder();
        if (usedBatch[stock][o.batchId] || usedNonce[stock][o.owner][o.agent][o.version][o.nonce]) {
            revert AlreadyUsed();
        }
        digest = orderHash(stock, o);
        _verifySigner(o.agent, digest, sig);
        if (!_allowed(stock, o.owner) || !_allowed(stock, o.agent)) revert Unauthorized();
        uint128 cost = o.buy ? uint128(o.lots) * o.limitPrice : o.lots;
        if (riskAccount[stock][o.owner]) {
            IStockPrivateRisk risk = IStockPrivateRisk(o.owner);
            if (!_allowed(stock, risk.owner())) revert Unauthorized();
            risk.checkPrivateOrder(stock, o.agent, o.buy, o.lots, o.limitPrice, o.version);
        } else {
            Mandate storage m = mandateOf[stock][o.owner][o.agent];
            if (m.version != o.version || m.buy != o.buy || m.expiry <= block.timestamp) revert Unauthorized();
            if (cost > m.maxOrderSpend || uint256(m.spent) + cost > m.totalSpend) revert CapExceeded();
        }
        Balance storage funds = balanceOf[stock][o.owner];
        if (o.buy ? funds.quoteFree < cost : funds.baseFree < uint256(o.lots) * LOT) revert InsufficientBalance();
    }

    function checkOrder(address stock, Order calldata o, bytes calldata sig) external view returns (bytes32) {
        _healthy(stock);
        oraclePriceBand(stock);
        return _check(stock, o, sig);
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

    function _apply(address stock, Order calldata o, uint64 fill, uint64 price) private {
        if (fill == 0) return;
        uint128 proceeds = uint128(fill) * price;
        uint256 shares = uint256(fill) * LOT;
        if (riskAccount[stock][o.owner]) {
            IStockPrivateRisk(o.owner)
                .authorizePrivateOrder(stock, o.agent, o.buy, o.lots, fill, o.limitPrice, price, o.version);
        } else {
            Mandate storage m = mandateOf[stock][o.owner][o.agent];
            uint128 charge = o.buy ? proceeds : fill;
            if (uint256(m.spent) + charge > m.totalSpend) revert CapExceeded();
            m.spent += charge;
        }
        Balance storage b = balanceOf[stock][o.owner];
        if (o.buy) {
            b.quoteFree -= proceeds;
            b.baseFree += shares;
        } else {
            b.baseFree -= shares;
            b.quoteFree += proceeds;
        }
    }

    function executeBatch(address stock, bytes32 id, SignedOrder[] calldata entries) external listed(stock) locked {
        if (msg.sender != operator[stock]) revert Unauthorized();
        _executeBatch(stock, id, entries);
    }

    /// @notice Any gas payer can carry an exact batch authorized by this venue's operator.
    function executeAuthorizedBatch(
        address stock,
        bytes32 id,
        SignedOrder[] calldata entries,
        bytes calldata operatorSignature
    ) external listed(stock) locked {
        _verifySigner(operator[stock], batchAuthorizationHash(stock, id, entries), operatorSignature);
        _executeBatch(stock, id, entries);
    }

    function _executeBatch(address stock, bytes32 id, SignedOrder[] calldata entries) private {
        if (id == 0 || usedBatch[stock][id] || entries.length == 0 || entries.length > MAX_ORDERS) {
            revert InvalidOrder();
        }
        _healthy(stock);
        (uint64 lo, uint64 hi) = oraclePriceBand(stock);
        Execution memory e;
        e.hashes = new bytes32[](entries.length);
        e.fills = new uint64[](entries.length);
        uint256 volume = _volume(entries, lo);
        uint64 price = lo;
        for (uint256 i; i < entries.length; ++i) {
            Order calldata o = entries[i].order;
            if (o.batchId != id) revert InvalidOrder();
            e.hashes[i] = _check(stock, o, entries[i].signature);
            usedNonce[stock][o.owner][o.agent][o.version][o.nonce] = true;
            if (!o.buy && o.limitPrice > lo && o.limitPrice <= hi) {
                uint256 candidateVolume = _volume(entries, o.limitPrice);
                if (candidateVolume > volume || (candidateVolume == volume && o.limitPrice < price)) {
                    volume = candidateVolume;
                    price = o.limitPrice;
                }
            }
        }
        if (volume > type(uint64).max) revert InvalidOrder();
        usedBatch[stock][id] = true;
        e.volume = uint64(volume);
        e.price = volume == 0 ? 0 : price;
        _fillSide(entries, true, e);
        _fillSide(entries, false, e);
        for (uint256 i; i < entries.length; ++i) {
            Order calldata o = entries[i].order;
            _apply(stock, o, e.fills[i], e.price);
            emit PrivateOrder(stock, id, e.hashes[i], o.owner, o.agent, o.buy, o.lots, e.fills[i], e.price);
        }
        emit PrivateBatch(stock, id, e.price, e.volume, uint16(entries.length));
    }
}

interface IHubStock {
    function oraclePaused() external view returns (bool);
}
