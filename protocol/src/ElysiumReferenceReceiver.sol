// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

/// @notice Stores USDC-denominated HyperCore observations delivered by the reviewed parent-chain relay.
/// @dev Only the canonical parent-contract alias can publish. No local wallet can choose a price.
contract ElysiumReferenceReceiver {
    struct Observation {
        uint64 priceMicros;
        uint64 sourceTimestamp;
        uint64 sequence;
        uint64 sourceBlock;
    }

    uint256 public constant parentChainId = 999;
    uint256 public immutable targetChainId;
    address public immutable owner;
    uint256 public supportedStockCount;
    address public immutable sourceRelay;
    address public immutable sourceAlias;
    address public immutable quoteToken;
    uint32 public immutable maxDeliveryDelay;
    mapping(address => bool) public supportedStock;
    mapping(address => Observation) public observation;

    error InvalidConfig();
    error UnauthorizedSource();
    error InvalidObservation();
    event ReferenceReceived(address indexed stock, uint64 priceMicros, uint64 sourceTimestamp, uint64 sequence, uint64 sourceBlock);

    constructor(address relay_, address quote_, uint256 targetChainId_, uint32 maxDelay_, address[] memory stocks) {
        if (relay_ == address(0) || quote_.code.length == 0 || targetChainId_ == 0 ||
            block.chainid != targetChainId_ || maxDelay_ == 0 || maxDelay_ > 3600 || stocks.length == 0 || stocks.length > 35)
            revert InvalidConfig();
        owner = msg.sender;
        sourceRelay = relay_;
        targetChainId = targetChainId_;
        quoteToken = quote_;
        maxDeliveryDelay = maxDelay_;
        unchecked { sourceAlias = address(uint160(relay_) + uint160(0x1111000000000000000000000000000000001111)); }
        _register(stocks);
    }

    /// @notice Only add stock addresses. The authenticated source and existing observations cannot be replaced.
    function registerStocks(address[] calldata stocks) external {
        if (msg.sender != owner || block.chainid != targetChainId) revert UnauthorizedSource();
        _register(stocks);
    }

    function _register(address[] memory stocks) private {
        if (stocks.length == 0 || supportedStockCount + stocks.length > 35) revert InvalidConfig();
        for (uint256 i; i < stocks.length; ++i) {
            address stock = stocks[i];
            if (stock == quoteToken || stock.code.length == 0 || supportedStock[stock]) revert InvalidConfig();
            supportedStock[stock] = true;
            ++supportedStockCount;
        }
    }

    function receivePrices(uint256 parent, uint256 target, address quote_, uint64 sourceBlock,
        uint64 observedAt, uint64 sequence, address[] calldata stocks, uint64[] calldata prices) external {
        if (msg.sender != sourceAlias || parent != parentChainId || target != targetChainId ||
            block.chainid != targetChainId || quote_ != quoteToken) revert UnauthorizedSource();
        if (stocks.length == 0 || stocks.length > 35 || stocks.length != prices.length || sourceBlock == 0 ||
            sequence == 0 || observedAt == 0 || observedAt > block.timestamp || block.timestamp - observedAt > maxDeliveryDelay)
            revert InvalidObservation();
        for (uint256 i; i < stocks.length; ++i) {
            Observation memory prior = observation[stocks[i]];
            if (!supportedStock[stocks[i]] || prices[i] == 0 || sequence <= prior.sequence ||
                observedAt < prior.sourceTimestamp || sourceBlock < prior.sourceBlock) revert InvalidObservation();
            for (uint256 j; j < i; ++j) if (stocks[j] == stocks[i]) revert InvalidObservation();
            observation[stocks[i]] = Observation(prices[i], observedAt, sequence, sourceBlock);
            emit ReferenceReceived(stocks[i], prices[i], observedAt, sequence, sourceBlock);
        }
    }

    function latestReference(address stock) external view returns (uint256 priceMicros, uint64 sourceTimestamp, uint64 sequence) {
        if (!supportedStock[stock]) revert InvalidConfig();
        Observation memory value = observation[stock];
        return (value.priceMicros, value.sourceTimestamp, value.sequence);
    }
}
