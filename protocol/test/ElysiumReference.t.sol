// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {HyperCorePriceRelay as Relay} from "../src/HyperCorePriceRelay.sol";
import {ElysiumReferenceReceiver as Receiver} from "../src/ElysiumReferenceReceiver.sol";

interface ReferenceVm {
    function chainId(uint256) external;
    function warp(uint256) external;
    function roll(uint256) external;
    function prank(address) external;
    function deal(address, uint256) external;
    function getNonce(address) external view returns (uint64);
    function mockCall(address, bytes calldata, bytes calldata) external;
    function expectRevert(bytes4) external;
}

contract ReferenceTokenFixture { function decimals() external pure returns(uint8) { return 6; } }
contract ReferenceRollupFixture { uint256 public chainId = 99901; }
contract ReferenceBridgeFixture {
    address public rollup;
    constructor(address value) { rollup = value; }
}
contract ReferenceInboxFixture {
    address public bridge;
    bytes public lastData;
    address public lastTarget;
    address public lastRefund;
    bool public failing;
    constructor(address value) { bridge = value; }
    function fail(bool value) external { failing = value; }
    function createRetryableTicket(address target, uint256 value, uint256, address refund, address,
        uint256, uint256, bytes calldata data) external payable returns(uint256) {
        require(!failing && value == 0);
        lastTarget = target;
        lastRefund = refund;
        lastData = data;
        return 42;
    }
}
contract ReferenceGatewayFixture {
    address public inbox;
    mapping(address => address) public calculateL2TokenAddress;
    constructor(address value) { inbox = value; }
    function set(address parent, address child) external { calculateL2TokenAddress[parent] = child; }
}
contract ReferenceEntryFixture {
    address public token;
    constructor(address value) { token = value; }
    function set(address value) external { token = value; }
}

contract ElysiumReferenceTest {
    ReferenceVm constant vm = ReferenceVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    ReferenceInboxFixture inbox;
    ReferenceGatewayFixture gateway;
    ReferenceEntryFixture entry;
    Relay relay;
    Receiver receiver;
    address parentQuote;
    address parentStock;
    address childQuote;
    address childStock;

    function _metadata(uint8 precision, uint64 raw) private {
        uint64[2] memory pair = [uint64(845), uint64(0)];
        vm.mockCall(address(0x080b), abi.encode(uint64(702)), abi.encode(Relay.SpotInfo("stock", pair)));
        uint64[] memory spots = new uint64[](1); spots[0] = 702;
        vm.mockCall(address(0x080c), abi.encode(uint64(845)),
            abi.encode(Relay.TokenInfo("stock", spots, 0, address(this), parentStock, precision, 8, 10)));
        vm.mockCall(address(0x080c), abi.encode(uint64(0)),
            abi.encode(Relay.TokenInfo("USDC", new uint64[](0), 0, address(0), address(entry), 8, 8, -2)));
        vm.mockCall(address(0x0808), abi.encode(uint64(702)), abi.encode(raw));
    }

    function setUp() public {
        vm.chainId(999); vm.warp(1000); vm.roll(100);
        parentQuote = address(new ReferenceTokenFixture());
        parentStock = address(new ReferenceTokenFixture());
        childQuote = address(new ReferenceTokenFixture());
        childStock = address(new ReferenceTokenFixture());
        entry = new ReferenceEntryFixture(parentQuote);
        inbox = new ReferenceInboxFixture(address(new ReferenceBridgeFixture(address(new ReferenceRollupFixture()))));
        gateway = new ReferenceGatewayFixture(address(inbox));
        gateway.set(parentQuote, childQuote); gateway.set(parentStock, childStock);
        _metadata(2, 100_000_000);
        uint64 next = vm.getNonce(address(this)) + 1;
        require(next > 0 && next < 128);
        address expectedRelay = address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", address(this), uint8(next))))));
        address[] memory stocks = new address[](1); stocks[0] = childStock;
        vm.chainId(99901);
        receiver = new Receiver(expectedRelay, childQuote, 99901, 600, stocks);
        vm.chainId(999);
        Relay.Market[] memory configs = new Relay.Market[](1);
        configs[0] = Relay.Market(parentStock, childStock, 702, 845, 2);
        relay = new Relay(address(inbox), address(receiver), childQuote, address(gateway), address(entry), configs);
        require(address(relay) == expectedRelay);
        vm.deal(address(this), 1 ether);
    }

    function _publish() private {
        vm.chainId(999);
        require(relay.relay{value:1_000_000}(10, 100_000, 1) == 42);
    }

    function _deliver() private {
        vm.chainId(99901);
        bytes memory payload = inbox.lastData();
        vm.prank(receiver.sourceAlias());
        (bool ok, bytes memory result) = address(receiver).call(payload);
        if (!ok) assembly ("memory-safe") { revert(add(result, 32), mload(result)) }
    }

    function testRelayEncodesActualSpotObservationAndReceiverAcceptsOnlyAlias() public {
        _publish();
        require(inbox.lastTarget() == address(receiver) && inbox.lastRefund() == address(this));
        _deliver();
        (uint256 price, uint64 timestamp, uint64 seq) = receiver.latestReference(childStock);
        require(price == 100e6 && timestamp == 1000 && seq == 1);
    }

    function testDirectParentAddressAndUnrelatedCallerCannotPublish() public {
        _publish(); vm.chainId(99901);
        bytes memory payload = inbox.lastData();
        vm.prank(address(relay));
        (bool ok,) = address(receiver).call(payload); require(!ok);
        (ok,) = address(receiver).call(payload); require(!ok);
        (uint256 price,,) = receiver.latestReference(childStock); require(price == 0);
    }

    function testReplayAndLateRetryableCannotRefreshTimestamp() public {
        _publish(); _deliver();
        bytes memory payload = inbox.lastData();
        vm.prank(receiver.sourceAlias());
        (bool ok,) = address(receiver).call(payload); require(!ok);
        vm.chainId(999); vm.warp(1001); _publish();
        payload = inbox.lastData();
        vm.warp(1602); vm.chainId(99901); vm.prank(receiver.sourceAlias());
        (ok,) = address(receiver).call(payload); require(!ok);
        (,uint64 timestamp,uint64 seq) = receiver.latestReference(childStock);
        require(timestamp == 1000 && seq == 1);
    }

    function testWrongQuoteOrDestinationDomainFails() public {
        address[] memory stocks = new address[](1); stocks[0] = childStock;
        uint64[] memory prices = new uint64[](1); prices[0] = 100e6;
        vm.chainId(99901); vm.prank(receiver.sourceAlias());
        vm.expectRevert(Receiver.UnauthorizedSource.selector);
        receiver.receivePrices(999, 4663, childQuote, 100, 1000, 1, stocks, prices);
        vm.prank(receiver.sourceAlias()); vm.expectRevert(Receiver.UnauthorizedSource.selector);
        receiver.receivePrices(999, 99901, parentQuote, 100, 1000, 1, stocks, prices);
    }

    function testPriceScalingUsesBaseSizeDecimalsAndNoExtraWrapperMultiplier() public {
        (,uint64[] memory prices,,) = relay.snapshot(); require(prices[0] == 100e6);
        _metadata(2, 0);
        vm.expectRevert(Relay.ReferenceUnavailable.selector); relay.snapshot();
    }

    function testWrongParentTokenMappingAndCoreQuoteRouteStopPublication() public {
        gateway.set(parentStock, childQuote);
        vm.expectRevert(Relay.ReferenceUnavailable.selector); relay.snapshot();
        gateway.set(parentStock, childStock);
        entry.set(parentStock);
        vm.expectRevert(Relay.InvalidConfig.selector); relay.snapshot();
    }

    function _secondMarket() private returns (Relay.Market[] memory next, address child) {
        address parent = address(new ReferenceTokenFixture());
        child = address(new ReferenceTokenFixture());
        gateway.set(parent, child);
        uint64[2] memory pair = [uint64(846),uint64(0)];
        vm.mockCall(address(0x080b), abi.encode(uint64(703)), abi.encode(Relay.SpotInfo("second",pair)));
        vm.mockCall(address(0x080c), abi.encode(uint64(846)),
            abi.encode(Relay.TokenInfo("second",new uint64[](0),0,address(this),parent,2,8,10)));
        vm.mockCall(address(0x0808), abi.encode(uint64(703)),abi.encode(uint64(200e6)));
        next = new Relay.Market[](1);
        next[0]=Relay.Market(parent,child,703,846,2);
    }

    function testAppendOnlyVerifiedMarketRegistrationDoesNotReplaceExistingSources() public {
        (Relay.Market[] memory next, address child) = _secondMarket();
        vm.prank(address(0xbad)); vm.expectRevert(Relay.InvalidConfig.selector); relay.registerMarkets(next);
        relay.registerMarkets(next);
        require(relay.marketCount()==2);
        vm.expectRevert(Relay.InvalidConfig.selector); relay.registerMarkets(next);
        address[] memory stocks=new address[](1);stocks[0]=child;
        vm.chainId(99901);
        vm.prank(address(0xbad));vm.expectRevert(Receiver.UnauthorizedSource.selector);receiver.registerStocks(stocks);
        receiver.registerStocks(stocks);
        vm.expectRevert(Receiver.InvalidConfig.selector);receiver.registerStocks(stocks);
        require(receiver.supportedStockCount()==2);
        _publish();_deliver();
        (uint256 first,,)=receiver.latestReference(childStock);
        (uint256 second,,)=receiver.latestReference(child);
        require(first==100e6 && second==200e6);
    }

    function testUnavailableSpotDoesNotPreventHealthySelectedDelivery() public {
        (Relay.Market[] memory next, address child) = _secondMarket();
        relay.registerMarkets(next);
        address[] memory additional = new address[](1);
        additional[0] = child;
        vm.chainId(99901);
        receiver.registerStocks(additional);
        _publish();
        _deliver();
        vm.chainId(999);
        vm.warp(1001);
        vm.roll(101);
        vm.mockCall(address(0x0808), abi.encode(uint64(702)), abi.encode(uint64(0)));
        (address[] memory stocks, uint64[] memory prices,,) = relay.snapshotAvailable();
        require(stocks[0] == childStock && stocks[1] == child && prices[0] == 0 && prices[1] == 200e6);
        uint256[] memory indices = new uint256[](1);
        indices[0] = 1;
        relay.relaySelected{value:1_000_000}(indices, 10, 100_000, 1);
        _deliver();
        (uint256 first, uint64 firstTime, uint64 firstSequence) = receiver.latestReference(childStock);
        (uint256 second, uint64 secondTime, uint64 secondSequence) = receiver.latestReference(child);
        require(first == 100e6 && firstTime == 1000 && firstSequence == 1);
        require(second == 200e6 && secondTime == 1001 && secondSequence == 2);
    }

    function testSelectedPublicationRejectsInvalidSelectionAndSharedFailure() public {
        (Relay.Market[] memory next,) = _secondMarket();
        relay.registerMarkets(next);
        uint256[] memory indices = new uint256[](0);
        vm.expectRevert(Relay.InvalidConfig.selector);
        relay.relaySelected{value:1_000_000}(indices, 10, 100_000, 1);
        indices = new uint256[](2);
        vm.expectRevert(Relay.InvalidConfig.selector);
        relay.relaySelected{value:1_000_000}(indices, 10, 100_000, 1);
        indices[0] = 1;
        vm.expectRevert(Relay.InvalidConfig.selector);
        relay.relaySelected{value:1_000_000}(indices, 10, 100_000, 1);
        indices[0] = 0;
        indices[1] = 2;
        vm.expectRevert(Relay.InvalidConfig.selector);
        relay.relaySelected{value:1_000_000}(indices, 10, 100_000, 1);
        indices[1] = 1;
        vm.mockCall(address(0x0808), abi.encode(uint64(702)), abi.encode(uint64(0)));
        vm.expectRevert(Relay.ReferenceUnavailable.selector);
        relay.relaySelected{value:1_000_000}(indices, 10, 100_000, 1);
        entry.set(parentStock);
        vm.expectRevert(Relay.InvalidConfig.selector);
        relay.snapshotAvailable();
        vm.expectRevert(Relay.InvalidConfig.selector);
        relay.relaySelected{value:1_000_000}(indices, 10, 100_000, 1);
        require(relay.sequence() == 0);
    }

    function testInboxRevertDoesNotConsumeSequence() public {
        inbox.fail(true);
        (bool ok,) = address(relay).call{value:1_000_000}(abi.encodeCall(relay.relay, (10, 100_000, 1)));
        require(!ok && relay.sequence() == 0);
        inbox.fail(false); _publish(); require(relay.sequence() == 1);
    }

    function testLaterBatchCanArriveFirstWithoutAllowingOldDataOverwrite() public {
        _publish(); bytes memory first = inbox.lastData();
        vm.warp(1001); vm.roll(101); _metadata(2, 101_000_000); _publish(); _deliver();
        vm.prank(receiver.sourceAlias());
        (bool ok,) = address(receiver).call(first); require(!ok);
        (uint256 price,,uint64 seq) = receiver.latestReference(childStock); require(price == 101e6 && seq == 2);
    }
}
