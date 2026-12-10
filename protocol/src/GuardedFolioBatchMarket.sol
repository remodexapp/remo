// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {FolioBatchMarket} from "./FolioBatchMarket.sol";

interface IUsdFeed {
    function decimals() external view returns (uint8);
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

interface IStockOracleStatus {
    function oraclePaused() external view returns (bool);
}

/// @notice Clears at the lowest maximum-volume price inside a band from two independently priced USD assets.
contract GuardedFolioBatchMarket is FolioBatchMarket {
    struct GuardConfig {
        address baseUsdFeed;
        address quoteUsdFeed;
        uint32 baseMaxAge;
        uint32 quoteMaxAge;
        uint16 maxDeviationBps;
        address sequencerUptimeFeed;
        uint32 sequencerGracePeriod;
    }

    IUsdFeed public immutable baseUsdFeed;
    IUsdFeed public immutable quoteUsdFeed;
    uint32 public immutable baseMaxAge;
    uint32 public immutable quoteMaxAge;
    uint16 public immutable maxDeviationBps;
    IUsdFeed public immutable sequencerUptimeFeed;
    uint32 public immutable sequencerGracePeriod;

    uint256 private constant BPS = 10_000;
    uint256 private constant ORACLE_READ_GAS = 500_000;

    error InvalidGuardConfig();
    error OracleUnavailable();
    error InsufficientOracleGas();

    constructor(address base_, address quote_, uint32 windowSeconds_, GuardConfig memory config)
        FolioBatchMarket(base_, quote_, windowSeconds_)
    {
        if (
            config.baseUsdFeed.code.length == 0 || config.quoteUsdFeed.code.length == 0
                || config.baseUsdFeed == config.quoteUsdFeed || config.baseMaxAge == 0 || config.quoteMaxAge == 0
                || config.maxDeviationBps >= BPS
                || (config.sequencerUptimeFeed == address(0)) != (config.sequencerGracePeriod == 0)
        ) revert InvalidGuardConfig();
        if (
            config.sequencerUptimeFeed != address(0)
                && (config.sequencerUptimeFeed.code.length == 0
                    || config.sequencerUptimeFeed == config.baseUsdFeed
                    || config.sequencerUptimeFeed == config.quoteUsdFeed)
        ) revert InvalidGuardConfig();

        baseUsdFeed = IUsdFeed(config.baseUsdFeed);
        quoteUsdFeed = IUsdFeed(config.quoteUsdFeed);
        baseMaxAge = config.baseMaxAge;
        quoteMaxAge = config.quoteMaxAge;
        maxDeviationBps = config.maxDeviationBps;
        sequencerUptimeFeed = IUsdFeed(config.sequencerUptimeFeed);
        sequencerGracePeriod = config.sequencerGracePeriod;
    }

    function _priceBand() internal view override returns (uint64, uint64) {
        // Forward the full budget even with EIP-150. A caller-supplied gas limit must
        // never turn a healthy reference into a zero-fill batch.
        if (gasleft() < ORACLE_READ_GAS + ORACLE_READ_GAS / 63 + 5_000) revert InsufficientOracleGas();
        // Solidity can revert while decoding malformed source data or doing checked
        // arithmetic. Isolate all source reads and arithmetic in this bounded call.
        try this.oraclePriceBand{gas: ORACLE_READ_GAS}() returns (uint64 floor, uint64 ceiling) {
            return (floor, ceiling);
        } catch {
            return (1, 0);
        }
    }

    /// @notice Rounded down to quote micro-units per lot for display. Reverts for invalid data.
    function referencePrice() external view returns (uint256) {
        (uint256 numerator, uint256 denominator) = _referenceRatio();
        return numerator / denominator;
    }

    /// @notice Exact inclusive band test. Reverts if source data cannot be read or represented.
    function checkOraclePrice(uint64 price) external view returns (bool) {
        (uint64 floor, uint64 ceiling) = oraclePriceBand();
        return floor <= price && price <= ceiling;
    }

    /// @notice Inclusive integer prices, in quote micro-units per lot. An empty range returns (1, 0).
    function oraclePriceBand() public view returns (uint64 floor, uint64 ceiling) {
        (uint256 numerator, uint256 denominator) = _referenceRatio();
        denominator *= BPS;
        // The numerator is strictly positive, so this ceil division needs no overflowing addition.
        uint256 low = (numerator * (BPS - maxDeviationBps) - 1) / denominator + 1;
        uint256 high = numerator * (BPS + maxDeviationBps) / denominator;
        if (low > type(uint64).max || low > high) return (1, 0);
        return (uint64(low), high > type(uint64).max ? type(uint64).max : uint64(high));
    }

    function _referenceRatio() private view returns (uint256 numerator, uint256 denominator) {
        if (IStockOracleStatus(address(base)).oraclePaused()) revert OracleUnavailable();
        if (address(sequencerUptimeFeed) != address(0)) {
            (, int256 status, uint256 startedAt,,) = sequencerUptimeFeed.latestRoundData();
            if (
                status != 0 || startedAt == 0 || startedAt > block.timestamp
                    || block.timestamp - startedAt <= sequencerGracePeriod
            ) revert OracleUnavailable();
        }

        // Both prices share 18 decimal places. Keep the ratio exact until comparison.
        numerator = _usdWad(baseUsdFeed, baseMaxAge) * 1e6;
        denominator = _usdWad(quoteUsdFeed, quoteMaxAge);
    }

    function _usdWad(IUsdFeed feed, uint32 maxAge) private view returns (uint256) {
        (uint80 round, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound) =
            feed.latestRoundData();
        if (
            round == 0 || answeredInRound < round || answer <= 0 || startedAt == 0 || startedAt > updatedAt
                || updatedAt > block.timestamp || block.timestamp - updatedAt > maxAge
        ) revert OracleUnavailable();
        uint8 decimals = feed.decimals();
        if (decimals > 18) revert OracleUnavailable();
        return uint256(answer) * 10 ** uint256(18 - decimals);
    }
}
