// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {ElysiumBridgedAssets as Assets} from "../src/ElysiumBridgedAssets.sol";

contract BridgeTokenFixture {
    address public l1Address;
    address public l2Gateway;
    uint8 public decimals;

    constructor(address parent, address gateway, uint8 precision) {
        l1Address = parent;
        l2Gateway = gateway;
        decimals = precision;
    }
}

contract BridgeGatewayFixture {
    mapping(address => address) public calculateL2TokenAddress;

    function set(address parent, address token) external {
        calculateL2TokenAddress[parent] = token;
    }
}

contract BridgeImplementationFixture {}

contract BridgeBeaconFixture {
    address public implementation;

    constructor(address initial) { implementation = initial; }

    function upgrade(address next) external { implementation = next; }
}

contract BridgeValidationHarness {
    function validate(Assets.BridgeProfile calldata bridge, Assets.AssetProfile calldata asset) external view {
        Assets.validate(bridge, asset);
    }
}

contract ElysiumBridgedAssetsTest {
    BridgeGatewayFixture gateway;
    BridgeBeaconFixture beacon;
    BridgeValidationHarness harness;
    Assets.BridgeProfile bridge;
    Assets.AssetProfile stock;
    Assets.AssetProfile cash;
    address constant STOCK_PARENT = address(0x111);
    address constant CASH_PARENT = address(0x222);

    function setUp() public {
        gateway = new BridgeGatewayFixture();
        address implementation = address(new BridgeImplementationFixture());
        beacon = new BridgeBeaconFixture(implementation);
        harness = new BridgeValidationHarness();
        bridge = Assets.BridgeProfile(address(gateway), address(gateway).codehash, address(beacon), implementation, implementation.codehash);
        address base = address(new BridgeTokenFixture(STOCK_PARENT, address(gateway), 18));
        address quote = address(new BridgeTokenFixture(CASH_PARENT, address(gateway), 6));
        stock = Assets.AssetProfile(base, STOCK_PARENT, base.codehash, 18);
        cash = Assets.AssetProfile(quote, CASH_PARENT, quote.codehash, 6);
        gateway.set(STOCK_PARENT, base);
        gateway.set(CASH_PARENT, quote);
    }

    function rejects(Assets.BridgeProfile memory b, Assets.AssetProfile memory a) private view {
        (bool ok,) = address(harness).staticcall(abi.encodeCall(harness.validate, (b, a)));
        require(!ok, "Unexpected accepted asset");
    }

    function testStockAndCashUseRealBridgeInterfacesWithoutRobinhoodIssuerMethods() public view {
        harness.validate(bridge, stock);
        harness.validate(bridge, cash);
    }

    function testWrongParentAssetAndReverseMappingFailClosed() public {
        Assets.AssetProfile memory wrong = stock;
        wrong.parentAsset = CASH_PARENT;
        rejects(bridge, wrong);
        gateway.set(STOCK_PARENT, cash.token);
        rejects(bridge, stock);
    }

    function testPrecisionAndRuntimeMustMatchReviewedProfile() public view {
        Assets.AssetProfile memory wrong = stock;
        wrong.decimals = 6;
        rejects(bridge, wrong);
        wrong = stock;
        wrong.runtimeHash = bytes32(uint256(1));
        rejects(bridge, wrong);
        wrong = stock;
        wrong.token = address(0x333);
        rejects(bridge, wrong);
    }

    function testUnexpectedGatewayAndBeaconUpgradeStopUse() public {
        Assets.BridgeProfile memory wrong = bridge;
        wrong.gatewayRuntimeHash = bytes32(uint256(1));
        rejects(wrong, stock);
        // Identical implementation bytecode at a new address is still a profile change.
        beacon.upgrade(address(new BridgeImplementationFixture()));
        rejects(bridge, stock);
    }
}
