// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {ElysiumStockHub as Hub, IElysiumQuoteOracle} from "../src/ElysiumStockHub.sol";
import {ElysiumBridgedAssets as Assets} from "../src/ElysiumBridgedAssets.sol";
import {FolioStockRiskAccount as Account} from "../src/FolioStockRiskAccount.sol";
import {ElysiumStockRiskAccount as ElyAccount} from "../src/ElysiumStockRiskAccount.sol";
import {
    BridgeTokenFixture,
    BridgeGatewayFixture,
    BridgeBeaconFixture,
    BridgeImplementationFixture
} from "./ElysiumBridgedAssets.t.sol";
import {RiskVm} from "./FolioRiskAccount.t.sol";

interface ElysiumVm is RiskVm {
    function chainId(uint256) external;
    function etch(address target, bytes calldata code) external;
}

contract ElysiumMarketTokenFixture is BridgeTokenFixture {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 private transferFee;
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(address parent, address gateway, uint8 precision) BridgeTokenFixture(parent, gateway, precision) {}

    function faucet(uint256 amount) external {
        balanceOf[msg.sender] += amount;
    }

    function setTransferFee(uint256 fee) external {
        transferFee = fee;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) private {
        balanceOf[from] -= amount;
        balanceOf[to] += amount - transferFee;
    }
}

contract ElysiumQuoteFixture is IElysiumQuoteOracle {
    struct Reference {
        uint256 priceMicros;
        uint64 sourceTimestamp;
        uint64 sequence;
    }

    address public immutable quoteToken;
    address private immutable publisher;
    mapping(address stock => Reference) private references;

    error UnauthorizedPublisher();

    constructor(address cash) {
        quoteToken = cash;
        publisher = msg.sender;
    }

    function publish(address stock, uint256 price, uint64 sourceTimestamp, uint64 sequence) external {
        if (msg.sender != publisher) revert UnauthorizedPublisher();
        references[stock] = Reference(price, sourceTimestamp, sequence);
    }

    function latestReference(address stock) external view returns (uint256, uint64, uint64) {
        Reference memory ref = references[stock];
        return (ref.priceMicros, ref.sourceTimestamp, ref.sequence);
    }
}

abstract contract ElysiumStockHubSetup {
    ElysiumVm internal constant vm = ElysiumVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint64 internal constant PRICE = 100e6;
    uint32 internal constant MAX_AGE = 1 hours;
    uint256 internal constant OP = 101;
    uint256 internal constant BID = 102;
    uint256 internal constant ASK = 103;
    address internal constant BUYER = address(0xb);
    address internal constant SELLER = address(0xa);
    bytes32 internal constant ID = keccak256("auction");

    Hub internal hub;
    address internal a;
    address internal b;
    ElysiumMarketTokenFixture internal cash;
    ElysiumQuoteFixture internal oracle;
    BridgeGatewayFixture internal gateway;
    BridgeBeaconFixture internal beacon;
    Assets.BridgeProfile internal bridge;
    Assets.AssetProfile internal cashProfile;
    Hub.MarketConfig[] internal initial;

    function setUp() public {
        vm.chainId(99901);
        vm.warp(10 days);
        gateway = new BridgeGatewayFixture();
        address implementation = address(new BridgeImplementationFixture());
        beacon = new BridgeBeaconFixture(implementation);
        bridge = Assets.BridgeProfile(
            address(gateway), address(gateway).codehash, address(beacon), implementation, implementation.codehash
        );
        cashProfile = _asset(address(0x100), 6);
        cash = ElysiumMarketTokenFixture(cashProfile.token);
        oracle = new ElysiumQuoteFixture(address(cash));
        initial.push(Hub.MarketConfig(_asset(address(0x101), 18), vm.addr(OP)));
        initial.push(Hub.MarketConfig(_asset(address(0x102), 18), vm.addr(OP)));
        a = initial[0].asset.token;
        b = initial[1].asset.token;
        hub = _newHub(address(oracle), MAX_AGE);
        _publish(a, 1);
        _publish(b, 1);
        _fund(a);
        _fund(b);
    }

    function _newHub(address source, uint32 maxAge) internal returns (Hub) {
        return new Hub(bridge, cashProfile, source, maxAge, initial);
    }

    function _asset(address parent, uint8 decimals) internal returns (Assets.AssetProfile memory) {
        address token = address(new ElysiumMarketTokenFixture(parent, address(gateway), decimals));
        gateway.set(parent, token);
        return Assets.AssetProfile(token, parent, token.codehash, decimals);
    }

    function _publish(address stock, uint64 sequence) internal {
        oracle.publish(stock, PRICE, uint64(block.timestamp), sequence);
    }

    function _fund(address stock) private {
        _fundBuyer(stock, BUYER);
        vm.startPrank(SELLER);
        ElysiumMarketTokenFixture(stock).faucet(2e18);
        ElysiumMarketTokenFixture(stock).approve(address(hub), 2e18);
        hub.deposit(stock, true, 2e18);
        hub.setMandate(stock, vm.addr(ASK), false, uint64(block.timestamp + 3 days), 2, 2);
        vm.stopPrank();
    }

    function _fundBuyer(address stock, address buyer) internal {
        vm.startPrank(buyer);
        cash.faucet(300e6);
        cash.approve(address(hub), 300e6);
        hub.deposit(stock, false, 300e6);
        hub.setMandate(stock, vm.addr(BID), true, uint64(block.timestamp + 3 days), 210e6, 300e6);
        vm.stopPrank();
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _signed(address stock, uint256 key, Hub.Order memory order)
        internal
        view
        returns (Hub.SignedOrder memory)
    {
        return Hub.SignedOrder(order, _sign(key, hub.orderHash(stock, order)));
    }

    function _orders(address stock, address seller, uint64 sellVersion, bytes32 id, uint64 nonce)
        internal
        view
        returns (Hub.SignedOrder[] memory entries)
    {
        uint64 expiry = uint64(block.timestamp + 1 hours);
        entries = new Hub.SignedOrder[](2);
        entries[0] = _signed(stock, BID, Hub.Order(BUYER, vm.addr(BID), true, 1, PRICE, 1, nonce, expiry, id));
        entries[1] =
            _signed(stock, ASK, Hub.Order(seller, vm.addr(ASK), false, 1, PRICE, sellVersion, nonce, expiry, id));
    }

    function _clear(address stock, bytes32 id, Hub.SignedOrder[] memory entries) internal {
        vm.prank(vm.addr(OP));
        hub.executeBatch(stock, id, entries);
    }

    function _balances(address stock, address trader, uint256 expectedBase, uint256 expectedQuote) internal view {
        (uint256 base, uint256 quote, uint256 baseLocked, uint256 quoteLocked) = hub.balanceOf(stock, trader);
        require(base == expectedBase && quote == expectedQuote && baseLocked == 0 && quoteLocked == 0);
    }
}

contract ElysiumStockHubTest is ElysiumStockHubSetup {
    function testUniformPricePriorityPartialFillAndSharedCustody() public {
        address higherBuyer = address(0xc);
        _fundBuyer(a, higherBuyer);
        uint64 expiry = uint64(block.timestamp + 1 hours);
        address bidAgent = vm.addr(BID);
        Hub.SignedOrder[] memory entries = new Hub.SignedOrder[](4);
        entries[0] = _signed(a, BID, Hub.Order(BUYER, bidAgent, true, 2, PRICE, 1, 1, expiry, ID));
        entries[1] = _signed(a, BID, Hub.Order(higherBuyer, bidAgent, true, 1, 101e6, 1, 1, expiry, ID));
        entries[2] = _signed(a, BID, Hub.Order(BUYER, bidAgent, true, 1, 99e6, 1, 2, expiry, ID));
        entries[3] = _signed(a, ASK, Hub.Order(SELLER, vm.addr(ASK), false, 2, PRICE, 1, 1, expiry, ID));
        _clear(a, ID, entries);

        _balances(a, BUYER, 1e18, 200e6);
        _balances(a, higherBuyer, 1e18, 200e6);
        _balances(a, SELLER, 0, 200e6);
        _balances(b, BUYER, 0, 300e6);
        _balances(b, SELLER, 2e18, 0);
        require(hub.usedNonce(a, BUYER, vm.addr(BID), 1, 2));
        require(hub.baseLiability(a) == 2e18 && hub.baseLiability(b) == 2e18);
        require(hub.quoteLiability(a) == 600e6 && hub.quoteLiability(b) == 300e6);
        require(hub.totalQuoteLiability() == 900e6 && cash.balanceOf(address(hub)) == 900e6);

        vm.startPrank(BUYER);
        vm.expectRevert();
        hub.withdraw(b, true, 1e18);
        hub.withdraw(a, true, 1e18);
        hub.withdraw(b, false, 300e6);
        vm.stopPrank();
        vm.prank(SELLER);
        hub.withdraw(a, false, 200e6);
        require(hub.baseLiability(a) == 1e18 && hub.baseLiability(b) == 2e18);
        require(hub.quoteLiability(a) == 400e6 && hub.quoteLiability(b) == 0);
        require(hub.totalQuoteLiability() == 400e6 && cash.balanceOf(address(hub)) == 400e6);
        require(cash.balanceOf(BUYER) == 300e6 && cash.balanceOf(SELLER) == 200e6);
        require(ElysiumMarketTokenFixture(a).balanceOf(BUYER) == 1e18);
    }

    function testOnlyOutOfBandCrossProducesZeroFillAndConsumesNonces() public {
        Hub.SignedOrder[] memory entries = _orders(a, SELLER, 1, ID, 1);
        entries[0].order.limitPrice = 98e6;
        entries[1].order.limitPrice = 97e6;
        entries[0] = _signed(a, BID, entries[0].order);
        entries[1] = _signed(a, ASK, entries[1].order);
        _clear(a, ID, entries);
        require(hub.usedBatch(a, ID));
        require(hub.usedNonce(a, BUYER, vm.addr(BID), 1, 1) && hub.usedNonce(a, SELLER, vm.addr(ASK), 1, 1));
        _balances(a, BUYER, 0, 300e6);
        _balances(a, SELLER, 2e18, 0);
        (,,,,, uint128 spent,) = hub.mandateOf(a, BUYER, vm.addr(BID));
        require(spent == 0 && hub.totalQuoteLiability() == 600e6);
    }

    function testElysiumDomainAndSponsoredAuthorizationBoundToChainStockVenueAndExactBook() public {
        require(block.chainid == 99901);
        Hub.SignedOrder[] memory entries = _orders(a, SELLER, 1, ID, 1);
        bytes memory auth = _sign(OP, hub.batchAuthorizationHash(a, ID, entries));
        vm.chainId(31337);
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.checkOrder(a, entries[0].order, entries[0].signature);
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.executeAuthorizedBatch(a, ID, entries, auth);

        vm.chainId(99901);
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.checkOrder(b, entries[0].order, entries[0].signature);
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.executeAuthorizedBatch(b, ID, entries, auth);
        Hub other = _newHub(address(oracle), MAX_AGE);
        vm.expectRevert(Hub.Unauthorized.selector);
        other.checkOrder(a, entries[0].order, entries[0].signature);
        vm.expectRevert(Hub.Unauthorized.selector);
        other.executeAuthorizedBatch(a, ID, entries, auth);

        Hub.SignedOrder[] memory reordered = new Hub.SignedOrder[](2);
        reordered[0] = entries[1];
        reordered[1] = entries[0];
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.executeAuthorizedBatch(a, ID, reordered, auth);
        vm.prank(BUYER);
        hub.executeAuthorizedBatch(a, ID, entries, auth);
        vm.expectRevert(Hub.InvalidOrder.selector);
        hub.executeAuthorizedBatch(a, ID, entries, auth);
        require(hub.usedBatch(a, ID) && !hub.usedBatch(b, ID));
    }

    function testCancelAndRevokeAreStockScoped() public {
        Hub.SignedOrder[] memory entries = _orders(a, SELLER, 1, ID, 1);
        address agent = vm.addr(BID);
        vm.prank(BUYER);
        hub.cancelIntent(a, BUYER, agent, 1, 1);
        vm.expectRevert(Hub.AlreadyUsed.selector);
        hub.checkOrder(a, entries[0].order, entries[0].signature);
        vm.prank(BUYER);
        hub.revokeMandate(a, agent);
        entries = _orders(a, SELLER, 1, ID, 2);
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.checkOrder(a, entries[0].order, entries[0].signature);
        _clear(b, ID, _orders(b, SELLER, 1, ID, 1));
    }

    function testOversizedBatchRejectedBeforeOrderEvaluation() public {
        Hub.SignedOrder[] memory entries = new Hub.SignedOrder[](33);
        vm.prank(vm.addr(OP));
        vm.expectRevert(Hub.InvalidOrder.selector);
        hub.executeBatch(a, ID, entries);
        require(!hub.usedBatch(a, ID));
    }

    function testSharedCashShortfallBlocksTradingInEveryMarket() public {
        bytes memory balanceRequest = abi.encodeWithSignature("balanceOf(address)", address(hub));
        vm.mockCall(address(cash), balanceRequest, abi.encode(599e6));
        Hub.SignedOrder[] memory entries = _orders(a, SELLER, 1, ID, 1);
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.checkOrder(a, entries[0].order, entries[0].signature);
        vm.prank(BUYER);
        vm.expectRevert(Hub.TransferFailed.selector);
        hub.withdraw(b, false, 1);
    }
}

contract ElysiumStockHubGuardTest is ElysiumStockHubSetup {
    function testOracleIdentityQuoteTokenAgeAndPriceBand() public {
        require(address(hub.referenceOracle()) == address(oracle) && hub.referenceMaxAge() == MAX_AGE);
        require(hub.referenceOracleCodehash() == address(oracle).codehash && hub.maxDeviationBps(a) == 100);
        oracle.publish(a, PRICE + 1, uint64(block.timestamp - MAX_AGE), 7);
        (uint256 priceMicros, uint64 sourceTimestamp, uint64 sequence) = hub.referenceDetails(a);
        require(priceMicros == PRICE + 1 && sourceTimestamp == block.timestamp - MAX_AGE && sequence == 7);
        (uint64 lo, uint64 hi) = hub.oraclePriceBand(a);
        require(lo == 99e6 + 1 && hi == 101e6 + 1);
        vm.prank(BUYER);
        vm.expectRevert(ElysiumQuoteFixture.UnauthorizedPublisher.selector);
        oracle.publish(a, 1, uint64(block.timestamp), 8);
        require(hub.referencePrice(a) == PRICE + 1);

        ElysiumQuoteFixture wrong = new ElysiumQuoteFixture(a);
        vm.expectRevert(Hub.InvalidConfig.selector);
        _newHub(address(wrong), MAX_AGE);
        vm.expectRevert(Hub.InvalidConfig.selector);
        _newHub(address(oracle), 0);
        vm.expectRevert(Hub.InvalidConfig.selector);
        _newHub(address(oracle), MAX_AGE + 1);
    }

    function testInvalidReferenceStopsOrderAdmissionAndSettlement() public {
        uint64 timestamp = uint64(block.timestamp);
        Hub.SignedOrder[] memory entries = _orders(a, SELLER, 1, ID, 1);
        oracle.publish(a, PRICE, timestamp - MAX_AGE - 1, 1);
        vm.expectRevert(Hub.OracleUnavailable.selector);
        hub.checkOrder(a, entries[0].order, entries[0].signature);
        vm.prank(vm.addr(OP));
        vm.expectRevert(Hub.OracleUnavailable.selector);
        hub.executeBatch(a, ID, entries);
        require(!hub.usedBatch(a, ID) && !hub.usedNonce(a, BUYER, vm.addr(BID), 1, 1));

        oracle.publish(a, PRICE, timestamp + 1, 2);
        _expectUnavailable();
        oracle.publish(a, PRICE, 0, 3);
        _expectUnavailable();
        oracle.publish(a, PRICE, timestamp, 0);
        _expectUnavailable();
        oracle.publish(a, 0, timestamp, 4);
        _expectUnavailable();
        oracle.publish(a, uint256(type(uint64).max) + 1, timestamp, 5);
        _expectUnavailable();
        oracle.publish(a, type(uint64).max, timestamp, 6);
        vm.expectRevert(Hub.OracleUnavailable.selector);
        hub.oraclePriceBand(a);

        _clear(b, ID, _orders(b, SELLER, 1, ID, 1));
        vm.etch(address(oracle), hex"00");
        _expectUnavailable();
        vm.prank(BUYER);
        hub.withdraw(a, false, 300e6);
        require(cash.balanceOf(BUYER) == 300e6);
    }

    function _expectUnavailable() private {
        vm.expectRevert(Hub.OracleUnavailable.selector);
        hub.referencePrice(a);
    }

    function testMarketRegistrationRejectsUnreviewedAssetsAndIsAppendOnly() public {
        Hub.MarketConfig[] memory extra = new Hub.MarketConfig[](1);
        Assets.AssetProfile memory asset = _asset(address(0x103), 18);
        extra[0] = Hub.MarketConfig(asset, vm.addr(OP));

        vm.prank(BUYER);
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.registerMarkets(extra);
        extra[0].asset.decimals = 6;
        vm.expectRevert(Hub.InvalidConfig.selector);
        hub.registerMarkets(extra);
        extra[0].asset.decimals = 18;

        gateway.set(asset.parentAsset, a);
        vm.expectRevert(Assets.InvalidBridgedAsset.selector);
        hub.registerMarkets(extra);
        gateway.set(asset.parentAsset, asset.token);
        hub.registerMarkets(extra);
        require(address(hub.base(asset.token)) == asset.token && address(hub.quote(asset.token)) == address(cash));
        require(hub.operator(asset.token) == vm.addr(OP));
        vm.expectRevert(Hub.InvalidConfig.selector);
        hub.registerMarkets(extra);

        cashProfile.decimals = 18;
        vm.expectRevert(Hub.InvalidConfig.selector);
        _newHub(address(oracle), MAX_AGE);
    }

    function testBridgeMappingDriftAndBeaconUpgradeStopNewSettlementButAllowWithdrawals() public {
        Hub.SignedOrder[] memory entries = _orders(a, SELLER, 1, ID, 1);
        address parent = initial[0].asset.parentAsset;
        gateway.set(parent, b);
        vm.prank(vm.addr(OP));
        vm.expectRevert(Assets.InvalidBridgedAsset.selector);
        hub.executeBatch(a, ID, entries);
        _clear(b, ID, _orders(b, SELLER, 1, ID, 1));

        gateway.set(parent, a);
        beacon.upgrade(address(new BridgeImplementationFixture()));
        vm.prank(vm.addr(OP));
        vm.expectRevert(Assets.InvalidBridgeProfile.selector);
        hub.executeBatch(a, ID, entries);
        vm.expectRevert(Assets.InvalidBridgeProfile.selector);
        hub.deposit(a, false, 1);
        require(!hub.usedBatch(a, ID));
        vm.prank(SELLER);
        hub.withdraw(a, true, 2e18);
        vm.prank(BUYER);
        hub.withdraw(a, false, 300e6);
        require(cash.balanceOf(BUYER) == 300e6 && ElysiumMarketTokenFixture(a).balanceOf(SELLER) == 2e18);
    }

    function testCustodyRejectsInexactTransfersAtomically() public {
        cash.setTransferFee(1);
        vm.startPrank(BUYER);
        cash.faucet(100e6);
        cash.approve(address(hub), 100e6);
        vm.expectRevert(Hub.TransferFailed.selector);
        hub.deposit(a, false, 100e6);
        vm.expectRevert(Hub.TransferFailed.selector);
        hub.withdraw(b, false, 100e6);
        vm.stopPrank();
        require(hub.totalQuoteLiability() == 600e6 && cash.balanceOf(address(hub)) == 600e6);
        require(cash.balanceOf(BUYER) == 100e6);
        _balances(a, BUYER, 0, 300e6);
        _balances(b, BUYER, 0, 300e6);
    }
}

contract ElysiumStockHubRiskTest is ElysiumStockHubSetup {
    function _policy() private view returns (Account.Policy memory) {
        return Account.Policy(vm.addr(ASK), 110e6, 150e6, 250e6, 1000, uint64(block.timestamp + 3 days));
    }

    function _account() private returns (Account account) {
        account = new Account(address(this), address(hub), a, address(hub).codehash, _policy());
        ElysiumMarketTokenFixture(a).faucet(3e18);
        ElysiumMarketTokenFixture(a).approve(address(account), 3e18);
        account.deposit(true, 3e18);
    }

    function testRiskAccountFundsRealHubAndEnforcesPerOrderDailyAndLifetimeLimits() public {
        Account account = _account();
        require(hub.riskAccount(a, address(account)) && !hub.riskAccount(b, address(account)));
        require(address(account.market()) == address(hub) && address(account.base()) == a);
        require(address(account.quote()) == address(cash) && account.highWatermark() == 300e6);
        Hub.SignedOrder[] memory entries = _orders(a, address(account), 1, ID, 1);
        uint64 expiry = uint64(block.timestamp + 1 hours);
        Hub.Order memory oversized = Hub.Order(address(account), vm.addr(ASK), false, 2, PRICE, 1, 1, expiry, ID);
        Hub.SignedOrder memory attempt = _signed(a, ASK, oversized);
        vm.expectRevert(Account.OverBudget.selector);
        hub.checkOrder(a, attempt.order, attempt.signature);
        _clear(a, ID, entries);
        require(account.dailyUsed() == PRICE && account.lifetimeUsed() == PRICE);
        _balances(a, address(account), 2e18, PRICE);

        bytes32 nextId = keccak256("second auction");
        entries = _orders(a, address(account), 1, nextId, 2);
        vm.prank(vm.addr(OP));
        vm.expectRevert(Account.OverBudget.selector);
        hub.executeBatch(a, nextId, entries);
        require(!hub.usedBatch(a, nextId) && !hub.usedNonce(a, BUYER, vm.addr(BID), 1, 2));

        vm.warp(block.timestamp + 1 days);
        _publish(a, 2);
        _clear(a, nextId, _orders(a, address(account), 1, nextId, 2));
        require(account.dailyUsed() == PRICE && account.lifetimeUsed() == 2 * PRICE);
        vm.warp(block.timestamp + 1 days);
        _publish(a, 3);
        bytes32 thirdId = keccak256("third auction");
        entries = _orders(a, address(account), 1, thirdId, 3);
        vm.prank(vm.addr(OP));
        vm.expectRevert(Account.OverBudget.selector);
        hub.executeBatch(a, thirdId, entries);
        require(!hub.usedBatch(a, thirdId));
    }

    function testRiskConfigurationAndRevocationInvalidateSponsoredBatchesAndOwnerCanWithdrawWithoutQuote() public {
        Account account = _account();
        Hub.SignedOrder[] memory entries = _orders(a, address(account), 1, ID, 1);
        bytes memory auth = _sign(OP, hub.batchAuthorizationHash(a, ID, entries));

        Account.Policy memory tighter = _policy();
        tighter.perOrderLimit = 105e6;
        account.configure(tighter);
        require(account.policyVersion() == 2 && account.activateAfter() == 0);
        vm.expectRevert(Account.StalePolicy.selector);
        hub.executeAuthorizedBatch(a, ID, entries, auth);

        entries = _orders(a, address(account), 2, ID, 1);
        hub.checkOrder(a, entries[1].order, entries[1].signature);
        auth = _sign(OP, hub.batchAuthorizationHash(a, ID, entries));
        account.revoke();
        vm.expectRevert(Account.StalePolicy.selector);
        hub.executeAuthorizedBatch(a, ID, entries, auth);
        require(!hub.usedBatch(a, ID) && !hub.usedNonce(a, BUYER, vm.addr(BID), 1, 1));
        require(account.lifetimeUsed() == 0);
        vm.warp(block.timestamp + MAX_AGE + 1);
        vm.prank(vm.addr(ASK));
        vm.expectRevert(Account.Unauthorized.selector);
        account.withdraw(true, 3e18);
        account.withdraw(true, 3e18);
        require(ElysiumMarketTokenFixture(a).balanceOf(address(this)) == 3e18);
        require(account.highWatermark() == 0);
    }
}


contract ElysiumMixedPrecisionTest is ElysiumStockHubSetup {
    function _registerEight() private returns (address token) {
        Assets.AssetProfile memory asset = _asset(address(0x777), 8);
        Hub.MarketConfig[] memory extra = new Hub.MarketConfig[](1);
        extra[0] = Hub.MarketConfig(asset, vm.addr(OP));
        hub.registerMarkets(extra);
        token = asset.token;
        _publish(token, 1);
    }

    function _risk(address token) private returns (ElyAccount account) {
        ElyAccount.Policy memory policy = ElyAccount.Policy(
            vm.addr(ASK), 500e6, 1000e6, 2000e6, 1000, uint64(block.timestamp + 3 days)
        );
        account = new ElyAccount(address(this), address(hub), token, address(hub).codehash, policy);
    }

    function testEightAndEighteenDecimalMarketSettlementAndWithdrawal() public {
        address eight = _registerEight();
        _fundBuyer(eight, BUYER);
        vm.startPrank(SELLER);
        ElysiumMarketTokenFixture(eight).faucet(2e8);
        ElysiumMarketTokenFixture(eight).approve(address(hub), 2e8);
        hub.deposit(eight, true, 2e8);
        hub.setMandate(eight, vm.addr(ASK), false, uint64(block.timestamp + 3 days), 2, 2);
        vm.stopPrank();
        _clear(eight, ID, _orders(eight, SELLER, 1, ID, 1));
        _clear(a, ID, _orders(a, SELLER, 1, ID, 1));
        _balances(eight, BUYER, 1e8, 200e6);
        _balances(eight, SELLER, 1e8, 100e6);
        _balances(a, BUYER, 1e18, 200e6);
        require(hub.baseLiability(eight) == 2e8 && hub.baseLiability(a) == 2e18);
        vm.prank(BUYER);
        hub.withdraw(eight, true, 1e8);
        vm.prank(SELLER);
        hub.withdraw(eight, true, 1e8);
        require(hub.baseLiability(eight) == 0);
        require(ElysiumMarketTokenFixture(eight).balanceOf(BUYER) == 1e8);
        require(ElysiumMarketTokenFixture(eight).balanceOf(SELLER) == 1e8);
    }

    function testEightDecimalSellRequiresWholeTokenAndNavTracksFractionAndRefund() public {
        address eight = _registerEight();
        _fundBuyer(eight, BUYER);
        ElyAccount account = _risk(eight);
        ElysiumMarketTokenFixture(eight).faucet(2e8 + 50_000_000);
        ElysiumMarketTokenFixture(eight).approve(address(account), 2e8 + 50_000_000);
        account.deposit(true, 2e8 + 50_000_000);
        require(account.baseUnit() == 1e8 && account.highWatermark() == 250e6);
        (uint64 mark, uint128 equity) = account.valuation();
        require(mark == PRICE && equity == 250e6);
        _clear(eight, ID, _orders(eight, address(account), 1, ID, 1));
        _balances(eight, address(account), 150_000_000, 100e6);
        require(account.dailyUsed() == 100e6);
        account.withdraw(true, 150_000_000);
        account.withdraw(false, 100e6);
        require(ElysiumMarketTokenFixture(eight).balanceOf(address(this)) == 150_000_000);
        require(cash.balanceOf(address(this)) == 100e6 && account.highWatermark() == 0);
        ElyAccount other = _risk(a);
        require(other.baseUnit() == 1e18);
    }

    function testInsufficientEightDecimalBaseAndMaximumLotBoundaries() public {
        address eight = _registerEight();
        vm.startPrank(SELLER);
        ElysiumMarketTokenFixture(eight).faucet(99_999_999);
        ElysiumMarketTokenFixture(eight).approve(address(hub), 99_999_999);
        hub.deposit(eight, true, 99_999_999);
        hub.setMandate(eight, vm.addr(ASK), false, uint64(block.timestamp + 3 days), type(uint128).max, type(uint128).max);
        vm.stopPrank();
        Hub.Order memory order = Hub.Order(SELLER, vm.addr(ASK), false, 1, PRICE, 1, 1, uint64(block.timestamp + 1 hours), ID);
        Hub.SignedOrder memory entry = _signed(eight, ASK, order);
        vm.expectRevert(Hub.InsufficientBalance.selector);
        hub.checkOrder(eight, entry.order, entry.signature);
        order.lots = type(uint64).max;
        entry = _signed(eight, ASK, order);
        vm.expectRevert(Hub.InsufficientBalance.selector);
        hub.checkOrder(eight, entry.order, entry.signature);
        require(hub.baseLiability(eight) == 99_999_999);
    }

    function testRejectsUnsupportedPrecisionAndWrongParentMapping() public {
        Hub.MarketConfig[] memory extra = new Hub.MarketConfig[](1);
        Assets.AssetProfile memory wrongPrecision = _asset(address(0x778), 9);
        extra[0] = Hub.MarketConfig(wrongPrecision, vm.addr(OP));
        vm.expectRevert(Hub.InvalidConfig.selector);
        hub.registerMarkets(extra);
        Assets.AssetProfile memory eight = _asset(address(0x779), 8);
        extra[0] = Hub.MarketConfig(eight, vm.addr(OP));
        gateway.set(eight.parentAsset, a);
        vm.expectRevert(Assets.InvalidBridgedAsset.selector);
        hub.registerMarkets(extra);
        gateway.set(eight.parentAsset, eight.token);
        extra[0].asset.decimals = 18;
        vm.expectRevert(Assets.InvalidBridgedAsset.selector);
        hub.registerMarkets(extra);
    }
}
