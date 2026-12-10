// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {ElysiumBridgedAssets as BridgedAssets} from "./ElysiumBridgedAssets.sol";
import {IAsset, IStockPrivateRisk} from "./ElysiumInterfaces.sol";

interface IElysiumQuoteOracle {
    function quoteToken() external view returns (address);
    function latestReference(address stock)
        external
        view
        returns (uint256 priceMicros, uint64 sourceTimestamp, uint64 sequence);
}

/// @notice Escrow for stock-scoped private auctions settled in bridged Elysium USDC.
/// @dev Reference prices are USDC per whole wrapped token, sourced from HyperCore spot.
contract ElysiumStockHub {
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
        BridgedAssets.AssetProfile asset;
        address operator;
    }

    address public immutable owner;
    IAsset private immutable cash;
    IElysiumQuoteOracle public immutable referenceOracle;
    bytes32 public immutable referenceOracleCodehash;
    uint32 public immutable referenceMaxAge;
    uint16 private constant BAND = 100;
    BridgedAssets.BridgeProfile public bridgeProfile;
    mapping(address token => BridgedAssets.AssetProfile) public assetProfile;
    mapping(address stock => address) public operator;
    mapping(address stock => uint256) public baseLiability;
    mapping(address stock => uint256) public quoteLiability;
    // All stock subledgers draw from the same physical cash balance.
    uint256 public totalQuoteLiability;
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

    event MarketRegistered(address indexed stock, address indexed parentAsset, address indexed operator);

    constructor(
        BridgedAssets.BridgeProfile memory bridge_,
        BridgedAssets.AssetProfile memory cash_,
        address oracle_,
        uint32 maxReferenceAge_,
        MarketConfig[] memory initial
    ) {
        if (
            cash_.decimals != 6 || oracle_.code.length == 0 || maxReferenceAge_ == 0 || maxReferenceAge_ > 3600
                || IElysiumQuoteOracle(oracle_).quoteToken() != cash_.token
        ) revert InvalidConfig();
        BridgedAssets.validate(bridge_, cash_);
        owner = msg.sender;
        cash = IAsset(cash_.token);
        referenceOracle = IElysiumQuoteOracle(oracle_);
        referenceOracleCodehash = oracle_.codehash;
        referenceMaxAge = maxReferenceAge_;
        bridgeProfile = bridge_;
        assetProfile[cash_.token] = cash_;
        _register(initial);
    }

    function registerMarkets(MarketConfig[] calldata configs) external locked {
        if (msg.sender != owner) revert Unauthorized();
        _register(configs);
    }

    function _register(MarketConfig[] memory configs) private {
        BridgedAssets.BridgeProfile memory bridge = bridgeProfile;
        for (uint256 i; i < configs.length; ++i) {
            MarketConfig memory config = configs[i];
            address stock = config.asset.token;
            if (
                config.operator == address(0) || operator[stock] != address(0) || stock == address(cash)
                    || (config.asset.decimals != 8 && config.asset.decimals != 18)
            ) revert InvalidConfig();
            BridgedAssets.validate(bridge, config.asset);
            operator[stock] = config.operator;
            assetProfile[stock] = config.asset;
            emit MarketRegistered(stock, config.asset.parentAsset, config.operator);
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
        _validateAssets(stock);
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

    function referenceDetails(address stock)
        public
        view
        listed(stock)
        returns (uint256 priceMicros, uint64 sourceTimestamp, uint64 sequence)
    {
        _validateAssets(stock);
        if (address(referenceOracle).codehash != referenceOracleCodehash) revert OracleUnavailable();
        (priceMicros, sourceTimestamp, sequence) = referenceOracle.latestReference(stock);
        if (
            priceMicros == 0 || priceMicros > type(uint64).max || sourceTimestamp == 0
                || sourceTimestamp > block.timestamp || block.timestamp - sourceTimestamp > referenceMaxAge
                || sequence == 0
        ) revert OracleUnavailable();
    }

    function referencePrice(address stock) external view returns (uint256 priceMicros) {
        (priceMicros,,) = referenceDetails(stock);
    }

    function oraclePriceBand(address stock) public view returns (uint64 lo, uint64 hi) {
        (uint256 price,,) = referenceDetails(stock);
        uint256 min = (price * (10_000 - BAND) - 1) / 10_000 + 1;
        uint256 max = price * (10_000 + uint256(BAND)) / 10_000;
        if (min > max || max > type(uint64).max) revert OracleUnavailable();
        return (uint64(min), uint64(max));
    }

    // The reviewed bridge tokens are permissionless. Exact token transfers enforce their actual transfer rules.
    function _allowed(address who) private pure returns (bool) {
        return who != address(0);
    }

    function _validateAssets(address stock) private view {
        BridgedAssets.BridgeProfile memory bridge = bridgeProfile;
        BridgedAssets.validate(bridge, assetProfile[stock]);
        BridgedAssets.validate(bridge, assetProfile[address(cash)]);
    }

    function _healthy(address stock) private view listed(stock) {
        _validateAssets(stock);
        if (
            IAsset(stock).balanceOf(address(this)) < baseLiability[stock]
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
            !_allowed(o.owner) || !_allowed(o.agent) || o.lots == 0 || o.limitPrice == 0 || o.expiry <= block.timestamp
                || o.batchId == 0 || sig.length != 65
        ) revert InvalidOrder();
        if (usedBatch[stock][o.batchId] || usedNonce[stock][o.owner][o.agent][o.version][o.nonce]) {
            revert AlreadyUsed();
        }
        digest = orderHash(stock, o);
        _verifySigner(o.agent, digest, sig);
        uint128 cost = o.buy ? uint128(o.lots) * o.limitPrice : o.lots;
        if (riskAccount[stock][o.owner]) {
            IStockPrivateRisk risk = IStockPrivateRisk(o.owner);
            if (!_allowed(risk.owner())) revert Unauthorized();
            risk.checkPrivateOrder(stock, o.agent, o.buy, o.lots, o.limitPrice, o.version);
        } else {
            Mandate storage m = mandateOf[stock][o.owner][o.agent];
            if (m.version != o.version || m.buy != o.buy || m.expiry <= block.timestamp) revert Unauthorized();
            if (cost > m.maxOrderSpend || uint256(m.spent) + cost > m.totalSpend) revert CapExceeded();
        }
        Balance storage funds = balanceOf[stock][o.owner];
        if (o.buy ? funds.quoteFree < cost : funds.baseFree < uint256(o.lots) * (10 ** uint256(assetProfile[stock].decimals))) revert InsufficientBalance();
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
        uint256 shares = uint256(fill) * (10 ** uint256(assetProfile[stock].decimals));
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
