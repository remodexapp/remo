// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

interface IReferenceInbox {
    function bridge() external view returns (address);
    function createRetryableTicket(address to, uint256 l2CallValue, uint256 maxSubmissionCost,
        address excessFeeRefundAddress, address callValueRefundAddress, uint256 gasLimit,
        uint256 maxFeePerGas, bytes calldata data) external payable returns (uint256);
}

interface IReferenceBridge { function rollup() external view returns (address); }
interface IReferenceRollup { function chainId() external view returns (uint256); }
interface IReferenceGateway {
    function inbox() external view returns (address);
    function calculateL2TokenAddress(address token) external view returns (address);
}
interface ICoreUSDCEntry { function token() external view returns (address); }
interface IParentQuoteToken { function decimals() external view returns (uint8); }
interface IReferenceTarget {
    function receivePrices(uint256 parent, uint256 target, address quote, uint64 sourceBlock,
        uint64 observedAt, uint64 sequence, address[] calldata stocks, uint64[] calldata prices) external;
}

/// @notice Observes HyperCore wrapped-token spot prices on HyperEVM and funds canonical retryable messages.
/// @dev Anyone can pay to relay a fresh observation; callers supply no price values.
contract HyperCorePriceRelay {
    struct Market {
        address parentToken;
        address childToken;
        uint64 marketIndex;
        uint64 tokenIndex;
        uint8 sizeDecimals;
    }

    // Read-precompile return layouts published by Hyperliquid.
    struct SpotInfo { string name; uint64[2] tokens; }
    struct TokenInfo {
        string name;
        uint64[] spots;
        uint64 deployerTradingFeeShare;
        address deployer;
        address evmContract;
        uint8 szDecimals;
        uint8 weiDecimals;
        int8 evmExtraWeiDecimals;
    }

    uint256 public constant parentChainId = 999;
    uint256 public constant targetChainId = 99901;
    address constant SPOT_PRICE = address(0x0808);
    address constant SPOT_INFO = address(0x080b);
    address constant TOKEN_INFO = address(0x080c);
    address public immutable owner;
    IReferenceInbox public immutable inbox;
    bytes32 public immutable inboxRuntimeHash;
    address public immutable receiver;
    address public immutable quoteToken;
    address public immutable parentQuoteToken;
    IReferenceGateway public immutable parentGateway;
    address public immutable coreDepositWallet;
    bytes32 public immutable gatewayRuntimeHash;
    bytes32 public immutable depositWalletRuntimeHash;
    uint64 public sequence;
    Market[] private markets;

    error InvalidConfig();
    error ReferenceUnavailable();
    error InvalidFeeBudget();
    event ReferenceTicket(uint256 indexed ticketId, uint64 indexed sequence, uint64 observedAt, uint64 sourceBlock, bytes32 pricesHash);

    constructor(address inbox_, address receiver_, address childQuote_, address gateway_, address depositWallet_, Market[] memory initial) {
        if (block.chainid != parentChainId || inbox_.code.length == 0 || receiver_ == address(0) ||
            childQuote_ == address(0) || gateway_.code.length == 0 || depositWallet_.code.length == 0 ||
            initial.length == 0 || initial.length > 35) revert InvalidConfig();
        owner = msg.sender;
        inbox = IReferenceInbox(inbox_);
        inboxRuntimeHash = inbox_.codehash;
        receiver = receiver_;
        quoteToken = childQuote_;
        parentGateway = IReferenceGateway(gateway_);
        coreDepositWallet = depositWallet_;
        gatewayRuntimeHash = gateway_.codehash;
        depositWalletRuntimeHash = depositWallet_.codehash;
        address parentQuote = ICoreUSDCEntry(depositWallet_).token();
        if (parentQuote.code.length == 0 || IParentQuoteToken(parentQuote).decimals() != 6) revert InvalidConfig();
        parentQuoteToken = parentQuote;
        _checkInbox();
        _checkQuote();
        _register(initial);
    }

    /// @notice Append verified markets without replacing any existing source or deploying another relay.
    function registerMarkets(Market[] calldata additional) external {
        if (msg.sender != owner || block.chainid != parentChainId) revert InvalidConfig();
        _checkInbox();
        _checkQuote();
        _register(additional);
    }

    function _register(Market[] memory initial) private {
        if (initial.length == 0 || markets.length + initial.length > 35) revert InvalidConfig();
        for (uint256 i; i < initial.length; ++i) {
            Market memory config = initial[i];
            if (config.parentToken.code.length == 0 || config.childToken == address(0) ||
                config.childToken == quoteToken || config.sizeDecimals > 8 || config.tokenIndex == 0) revert InvalidConfig();
            for (uint256 j; j < markets.length; ++j) if (markets[j].childToken == config.childToken ||
                markets[j].parentToken == config.parentToken || markets[j].marketIndex == config.marketIndex) revert InvalidConfig();
            if (parentGateway.calculateL2TokenAddress(config.parentToken) != config.childToken) revert InvalidConfig();
            _read(config);
            markets.push(config);
        }
    }

    function _checkInbox() private view {
        if (address(inbox).codehash != inboxRuntimeHash ||
            IReferenceRollup(IReferenceBridge(inbox.bridge()).rollup()).chainId() != targetChainId) revert InvalidConfig();
    }

    function marketCount() external view returns (uint256) { return markets.length; }
    function marketConfig(uint256 index) external view returns (Market memory) { return markets[index]; }

    function _checkQuote() private view {
        if (address(parentGateway).codehash != gatewayRuntimeHash ||
            coreDepositWallet.codehash != depositWalletRuntimeHash || parentGateway.inbox() != address(inbox) ||
            ICoreUSDCEntry(coreDepositWallet).token() != parentQuoteToken ||
            parentGateway.calculateL2TokenAddress(parentQuoteToken) != quoteToken) revert InvalidConfig();
        (bool ok, bytes memory data) = TOKEN_INFO.staticcall{gas:100000}(abi.encode(uint64(0)));
        if (!ok || data.length == 0) revert ReferenceUnavailable();
        TokenInfo memory quote = abi.decode(data, (TokenInfo));
        if (quote.evmContract != coreDepositWallet ||
            int16(uint16(quote.weiDecimals)) + int16(quote.evmExtraWeiDecimals) != 6) revert ReferenceUnavailable();
    }

    function _read(Market memory config) private view returns (uint64) {
        (bool ok, bytes memory data) = SPOT_INFO.staticcall{gas:100000}(abi.encode(config.marketIndex));
        if (!ok || data.length == 0) revert ReferenceUnavailable();
        SpotInfo memory spot = abi.decode(data, (SpotInfo));
        if (spot.tokens[0] != config.tokenIndex || spot.tokens[1] != 0 ||
            parentGateway.calculateL2TokenAddress(config.parentToken) != config.childToken) revert ReferenceUnavailable();
        (ok, data) = TOKEN_INFO.staticcall{gas:100000}(abi.encode(config.tokenIndex));
        if (!ok || data.length == 0) revert ReferenceUnavailable();
        TokenInfo memory token = abi.decode(data, (TokenInfo));
        if (token.evmContract != config.parentToken || token.szDecimals != config.sizeDecimals) revert ReferenceUnavailable();
        (ok, data) = SPOT_PRICE.staticcall{gas:100000}(abi.encode(config.marketIndex));
        if (!ok || data.length != 32) revert ReferenceUnavailable();
        uint256 raw = abi.decode(data, (uint64));
        uint256 micros = raw * 1e6 / (10 ** (8 - config.sizeDecimals));
        if (micros == 0 || micros > type(uint64).max) revert ReferenceUnavailable();
        // HyperCore already quotes the wrapped share against USDC; applying ERC4626 conversion again would double count.
        return uint64(micros);
    }

    function snapshot() public view returns (address[] memory stocks, uint64[] memory prices, uint64 observedAt, uint64 sourceBlock) {
        (observedAt, sourceBlock) = _observationContext();
        stocks = new address[](markets.length);
        prices = new uint64[](markets.length);
        for (uint256 i; i < markets.length; ++i) {
            stocks[i] = markets[i].childToken;
            prices[i] = _read(markets[i]);
        }
    }

    /// @notice Return the registered order of markets. A zero price identifies an unavailable market.
    function snapshotAvailable() external view returns (
        address[] memory stocks, uint64[] memory prices, uint64 observedAt, uint64 sourceBlock
    ) {
        (observedAt, sourceBlock) = _observationContext();
        stocks = new address[](markets.length);
        prices = new uint64[](markets.length);
        for (uint256 i; i < markets.length; ++i) {
            stocks[i] = markets[i].childToken;
            try this.marketPrice{gas:400000}(i) returns (uint64 price) { prices[i] = price; } catch {}
        }
    }

    /// @dev External self-call boundary allows the availability scan to isolate each spot failure.
    function marketPrice(uint256 index) external view returns (uint64) {
        if (msg.sender != address(this)) revert InvalidConfig();
        return _read(markets[index]);
    }

    function _observationContext() private view returns (uint64 observedAt, uint64 sourceBlock) {
        if (block.chainid != parentChainId || block.timestamp > type(uint64).max || block.number > type(uint64).max)
            revert ReferenceUnavailable();
        _checkInbox();
        _checkQuote();
        // This is the time the current onchain spot state was observed, not an exchange trade timestamp.
        return (uint64(block.timestamp), uint64(block.number));
    }

    function relay(uint256 maxSubmissionCost, uint256 gasLimit, uint256 maxFeePerGas) external payable returns (uint256 ticketId) {
        (address[] memory stocks, uint64[] memory prices, uint64 observedAt, uint64 sourceBlock) = snapshot();
        return _publish(stocks, prices, observedAt, sourceBlock, maxSubmissionCost, gasLimit, maxFeePerGas);
    }

    /// @notice Publish only the specified registered markets, using their current onchain prices.
    function relaySelected(uint256[] calldata indices, uint256 maxSubmissionCost, uint256 gasLimit, uint256 maxFeePerGas)
        external payable returns (uint256 ticketId)
    {
        (uint64 observedAt, uint64 sourceBlock) = _observationContext();
        if (indices.length == 0 || indices.length > markets.length) revert InvalidConfig();
        address[] memory stocks = new address[](indices.length);
        uint64[] memory prices = new uint64[](indices.length);
        for (uint256 i; i < indices.length; ++i) {
            uint256 index = indices[i];
            if (index >= markets.length || (i > 0 && index <= indices[i - 1])) revert InvalidConfig();
            Market memory config = markets[index];
            stocks[i] = config.childToken;
            prices[i] = _read(config);
        }
        return _publish(stocks, prices, observedAt, sourceBlock, maxSubmissionCost, gasLimit, maxFeePerGas);
    }

    function _publish(address[] memory stocks, uint64[] memory prices, uint64 observedAt, uint64 sourceBlock,
        uint256 maxSubmissionCost, uint256 gasLimit, uint256 maxFeePerGas) private returns (uint256 ticketId)
    {
        if (gasLimit == 0 || maxFeePerGas == 0 || msg.value < maxSubmissionCost + gasLimit * maxFeePerGas)
            revert InvalidFeeBudget();
        uint64 next = ++sequence;
        bytes memory data = abi.encodeCall(IReferenceTarget.receivePrices,
            (parentChainId, targetChainId, quoteToken, sourceBlock, observedAt, next, stocks, prices));
        ticketId = _submit(data, maxSubmissionCost, gasLimit, maxFeePerGas);
        emit ReferenceTicket(ticketId, next, observedAt, sourceBlock, keccak256(abi.encode(stocks, prices)));
    }

    function _submit(bytes memory data, uint256 maxSubmissionCost, uint256 gasLimit, uint256 maxFeePerGas)
        private returns (uint256) {
        return inbox.createRetryableTicket{value:msg.value}(receiver, 0, maxSubmissionCost,
            msg.sender, msg.sender, gasLimit, maxFeePerGas, data);
    }
}
