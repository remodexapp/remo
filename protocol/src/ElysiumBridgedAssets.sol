// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

interface IElysiumBridgeToken {
    function l1Address() external view returns (address);
    function l2Gateway() external view returns (address);
    function decimals() external view returns (uint8);
}

interface IElysiumTokenGateway {
    function calculateL2TokenAddress(address parentAsset) external view returns (address);
}

interface IElysiumTokenBeacon {
    function implementation() external view returns (address);
}

/// @notice Validates an explicitly reviewed Orbit token profile, without inventing issuer pause methods.
/// @dev Gateway runtime and beacon implementation pins supplement, but do not replace, bridge provenance review.
library ElysiumBridgedAssets {
    struct BridgeProfile {
        address gateway;
        bytes32 gatewayRuntimeHash;
        address beacon;
        address implementation;
        bytes32 implementationRuntimeHash;
    }

    struct AssetProfile {
        address token;
        address parentAsset;
        bytes32 runtimeHash;
        uint8 decimals;
    }

    error InvalidBridgeProfile();
    error InvalidBridgedAsset();

    function validate(BridgeProfile memory bridge, AssetProfile memory asset) internal view {
        if (
            bridge.gateway.code.length == 0 || bridge.beacon.code.length == 0
                || bridge.implementation.code.length == 0 || bridge.gateway.codehash != bridge.gatewayRuntimeHash
                || bridge.implementation.codehash != bridge.implementationRuntimeHash
                || IElysiumTokenBeacon(bridge.beacon).implementation() != bridge.implementation
        ) revert InvalidBridgeProfile();
        if (
            asset.token.code.length == 0 || asset.parentAsset == address(0) || asset.decimals > 18
                || asset.token.codehash != asset.runtimeHash
                || IElysiumBridgeToken(asset.token).decimals() != asset.decimals
                || IElysiumBridgeToken(asset.token).l1Address() != asset.parentAsset
                || IElysiumBridgeToken(asset.token).l2Gateway() != bridge.gateway
                || IElysiumTokenGateway(bridge.gateway).calculateL2TokenAddress(asset.parentAsset) != asset.token
        ) revert InvalidBridgedAsset();
    }
}
