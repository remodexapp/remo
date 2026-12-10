// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {FolioPrivateMarket} from "../src/FolioPrivateMarket.sol";
import {FolioRiskAccount} from "../src/FolioRiskAccount.sol";
import {GuardedFolioBatchMarket} from "../src/GuardedFolioBatchMarket.sol";
import {DevToken} from "../src/DevToken.sol";
import {StockFixture, FeedFixture} from "./GuardedFolioBatchMarket.t.sol";

interface RiskVm {
    function warp(uint256) external;
    function prank(address) external;
    function expectRevert(bytes4) external;
    function expectRevert() external;
    function mockCall(address target, bytes calldata selector, bytes calldata data) external;
    function addr(uint256 key) external pure returns (address);
    function sign(uint256 key, bytes32 digest) external pure returns (uint8, bytes32, bytes32);
    function startPrank(address who) external;
    function stopPrank() external;
}

contract RiskVenueFixture is GuardedFolioBatchMarket {
    mapping(address => bool) public registered;

    constructor(address stock, address cash, GuardConfig memory config)
        GuardedFolioBatchMarket(stock, cash, 60, config)
    {}

    function riskSettlementVersion() external pure returns (bytes32) {
        return keccak256("FolioPrivateRisk/1");
    }

    function registerRiskAccount() external {
        registered[msg.sender] = true;
    }

    function fill(
        FolioRiskAccount account,
        address agent,
        bool buy,
        uint64 lots,
        uint64 filled,
        uint64 limit,
        uint64 execution,
        uint64 version
    ) external {
        require(registered[address(account)]);
        account.authorizePrivateOrder(agent, buy, lots, filled, limit, execution, version);
    }
}

contract FolioRiskAccountTest {
    RiskVm private constant vm = RiskVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint64 private constant P = 100e6;
    address private constant SESSION = address(0xB0B);
    StockFixture private stock;
    DevToken private cash;
    FeedFixture private stockFeed;
    FeedFixture private cashFeed;
    GuardedFolioBatchMarket private market;
    RiskVenueFixture private venue;
    FolioRiskAccount private legacy;
    FolioRiskAccount private account;

    function setUp() public {
        vm.warp(7 days);
        stock = new StockFixture();
        cash = new DevToken("Cash", "CASH", 6);
        vm.mockCall(address(stock), abi.encodeWithSignature("ACCESS_CONTROLLED_REGISTRY()"), abi.encode(address(stock)));
        vm.mockCall(address(stock), abi.encodePacked(bytes4(keccak256("isBlocked(address)"))), abi.encode(false));
        vm.mockCall(address(cash), abi.encodePacked(bytes4(keccak256("isFrozen(address)"))), abi.encode(false));
        stockFeed = new FeedFixture(8, 100e8, block.timestamp);
        cashFeed = new FeedFixture(8, 1e8, block.timestamp);
        GuardedFolioBatchMarket.GuardConfig memory cfg = GuardedFolioBatchMarket.GuardConfig(
            address(stockFeed), address(cashFeed), 30 days, 30 days, 200, address(0), 0
        );
        market = new GuardedFolioBatchMarket(address(stock), address(cash), 60, cfg);
        venue = new RiskVenueFixture(address(stock), address(cash), cfg);
        legacy = _new(address(market));
        account = _new(address(venue));
        cash.faucet(10_000e6);
        stock.faucet(100e18);
        cash.approve(address(legacy), type(uint256).max);
        cash.approve(address(account), type(uint256).max);
        stock.approve(address(legacy), type(uint256).max);
        stock.approve(address(account), type(uint256).max);
        legacy.deposit(false, 1_000e6);
        account.deposit(true, 10e18);
    }

    function _policy() private view returns (FolioRiskAccount.Policy memory) {
        return FolioRiskAccount.Policy(SESSION, 300e6, 450e6, 700e6, 1000, uint64(block.timestamp + 7 days));
    }

    function _new(address m) private returns (FolioRiskAccount) {
        return new FolioRiskAccount(address(this), m, m.codehash, _policy());
    }

    function _mark(uint256 cashPerShare) private {
        stockFeed.setRound(int256(cashPerShare * 1e8), block.timestamp, block.timestamp, 3);
    }

    function _public(bool buy, uint64 lots) private {
        vm.prank(SESSION);
        legacy.submitOrder(legacyVersion, publicEpoch, buy, lots, P);
    }

    uint64 private legacyVersion = 1;
    uint64 private publicEpoch = 1;

    function _fill(bool buy, uint64 lots, uint64 filled, uint64 limit, uint64 execution) private {
        venue.fill(account, SESSION, buy, lots, filled, limit, execution, 1);
    }

    function testBindingRouteAndSessionAuthority() public {
        require(account.settlementProtected() && venue.registered(address(account)) && !legacy.settlementProtected());
        vm.expectRevert(FolioRiskAccount.InvalidMarket.selector);
        new FolioRiskAccount(address(this), address(venue), bytes32(uint256(1)), _policy());
        vm.prank(SESSION);
        vm.expectRevert(FolioRiskAccount.WrongRoute.selector);
        account.submitOrder(1, 1, false, 1, P);
        vm.expectRevert(FolioRiskAccount.Unauthorized.selector);
        account.authorizePrivateOrder(SESSION, false, 1, 1, P, P, 1);
        vm.expectRevert(FolioRiskAccount.Unauthorized.selector);
        legacy.submitOrder(1, 1, true, 1, P);
        vm.prank(SESSION);
        vm.expectRevert(FolioRiskAccount.Unauthorized.selector);
        account.withdraw(true, 1e18);
        vm.prank(SESSION);
        vm.expectRevert(FolioRiskAccount.Unauthorized.selector);
        account.configure(_policy());
        vm.expectRevert(FolioRiskAccount.Unauthorized.selector);
        venue.fill(account, address(this), false, 1, 1, P, P, 1);
        require(account.lifetimeUsed() == 0 && legacy.lifetimeUsed() == 0);
    }

    function testPartialSellAboveLimitChargedAtExecutionAndFullSizeLimited() public {
        _fill(false, 2, 1, P - 10e6, P + 2e6);
        require(account.lifetimeUsed() == 102e6 && account.dailyUsed() == 102e6);
        vm.expectRevert(FolioRiskAccount.OverBudget.selector);
        _fill(false, 3, 1, P - 10e6, P + 2e6);
        _fill(false, 2, 0, P, 0);
        require(account.dailyUsed() == 102e6);
        vm.expectRevert(FolioRiskAccount.InvalidOrder.selector);
        _fill(false, 1, 2, P, P);
        vm.expectRevert(FolioRiskAccount.InvalidOrder.selector);
        _fill(false, 1, 1, P, P - 1);
    }

    function testPrivateDailyCumulativeAndUtcBoundary() public {
        _fill(false, 3, 3, P, P);
        _fill(false, 1, 1, P, P);
        vm.expectRevert(FolioRiskAccount.OverBudget.selector);
        account.checkPrivateOrder(SESSION, false, 1, P, 1);
        vm.warp(8 days);
        _fill(false, 3, 3, P, P);
        require(account.dailyUsed() == 300e6 && account.lifetimeUsed() == 700e6 && account.usageDay() == 8);
        vm.warp(9 days);
        vm.expectRevert(FolioRiskAccount.OverBudget.selector);
        _fill(false, 1, 1, P, P);
    }

    function testDrawdownRecheckedAtExecutionAndSellRemainsAvailable() public {
        account.checkPrivateOrder(SESSION, true, 1, P, 1);
        _mark(90);
        vm.expectRevert(FolioRiskAccount.Drawdown.selector);
        _fill(true, 1, 1, P, P);
        _fill(false, 1, 1, 89e6, 90e6);
        require(account.dailyUsed() == 90e6 && account.highWatermark() == 1_000e6);
    }

    function testCapitalFlowsPreserveDrawdownAndLooseTransfersAreExcluded() public {
        _mark(80);
        account.deposit(false, 800e6);
        require(account.highWatermark() == 2_000e6);
        account.withdraw(false, 800e6);
        require(account.highWatermark() == 1_000e6);
        cash.transfer(address(account), 2_000e6);
        vm.expectRevert(FolioRiskAccount.Drawdown.selector);
        account.checkPrivateOrder(SESSION, true, 1, P, 2);
        vm.prank(SESSION);
        vm.expectRevert(FolioRiskAccount.Unauthorized.selector);
        account.recoverLoose(false);
        account.recoverLoose(false);
        require(cash.balanceOf(address(account)) == 0);
        account.withdraw(true, 10e18);
        require(account.highWatermark() == 0 && account.policyVersion() == 3);
    }

    function testStaleFeedsFailClosedAndOwnerCanExit() public {
        stockFeed.setRound(0, block.timestamp, block.timestamp, 3);
        vm.expectRevert();
        account.checkPrivateOrder(SESSION, true, 1, P, 1);
        uint256 initial = stock.balanceOf(address(this));
        account.withdraw(true, 3e18);
        require(account.highWatermark() == 1_000e6);
        account.withdraw(true, 7e18);
        require(account.highWatermark() == 0 && stock.balanceOf(address(this)) == initial + 10e18);
    }

    function testLegacyRefusesBlockedSessionAndFrozenBeneficiary() public {
        vm.mockCall(address(stock), abi.encodeWithSignature("isBlocked(address)", SESSION), abi.encode(true));
        vm.expectRevert(FolioRiskAccount.Unauthorized.selector);
        _public(true, 1);
        vm.mockCall(address(stock), abi.encodeWithSignature("isBlocked(address)", SESSION), abi.encode(false));
        vm.mockCall(address(cash), abi.encodeWithSignature("isFrozen(address)", address(this)), abi.encode(true));
        vm.expectRevert(FolioRiskAccount.Unauthorized.selector);
        _public(true, 1);
    }

    function testLegacyRealClearUsesAccountAsFundOwnerAndAgent() public {
        _public(true, 2);
        (,,, uint256 locked) = market.balanceOf(address(legacy));
        require(locked == 2 * P);
        stock.approve(address(market), 2e18);
        market.deposit(true, 2e18);
        market.setMandate(address(this), false, uint64(block.timestamp + 1 days), 2, 2);
        market.submitOrder(1, 1, address(this), false, 2, P);
        vm.warp(market.closesAt());
        market.clear(1);
        (uint256 shares, uint256 free,,) = market.balanceOf(address(legacy));
        require(shares == 2e18 && free == 800e6 && legacy.lifetimeUsed() == 200e6);
    }

    function testLegacyCancelCannotRecycleChargesAndRiskIsolatedAcrossAccounts() public {
        _public(true, 3);
        vm.expectRevert(FolioRiskAccount.OutstandingOrder.selector);
        _public(true, 1);
        legacy.cancelOrder();
        legacyVersion = 2;
        vm.expectRevert(FolioRiskAccount.OverBudget.selector);
        _public(true, 2);
        _public(true, 1);
        require(legacy.dailyUsed() == 400e6 && account.dailyUsed() == 0);
    }

    function testMidnightExpiringLegacyReservationCannotSettleOnNewDay() public {
        vm.warp(8 days - 10);
        _public(true, 2);
        stock.approve(address(market), 2e18);
        market.deposit(true, 2e18);
        market.setMandate(address(this), false, uint64(block.timestamp + 1 days), 2, 2);
        market.submitOrder(1, 1, address(this), false, 2, P);
        vm.warp(8 days + 51);
        market.clear(1);
        (uint256 shares, uint256 free,, uint256 locked) = market.balanceOf(address(legacy));
        require(shares == 0 && locked == 0 && free == 1_000e6);
        publicEpoch = 2;
        _public(true, 3);
        require(legacy.dailyUsed() == 300e6 && legacy.lifetimeUsed() == 500e6);
    }

    function testImmediateTightenVoidsLegacyEvenAfterCutoff() public {
        _public(true, 1);
        FolioRiskAccount.Policy memory next = _policy();
        next.perOrderLimit = 90e6;
        vm.warp(market.closesAt());
        legacy.configure(next);
        require(legacy.policyVersion() == 2 && !market.getOrder(0).open);
        require(legacy.lifetimeUsed() == 100e6);
        vm.expectRevert(FolioRiskAccount.StalePolicy.selector);
        _public(true, 1);
    }

    function testWideningRotationAndReusingOldKeyNeedDelayAndNewVersion() public {
        _fill(false, 1, 1, P, P);
        FolioRiskAccount.Policy memory next = _policy();
        next.session = address(0xCAFE);
        next.dailyLimit = 600e6;
        account.configure(next);
        vm.warp(account.activateAfter() - 1);
        vm.expectRevert(FolioRiskAccount.Pending.selector);
        account.activate();
        vm.warp(block.timestamp + 1);
        account.activate();
        vm.expectRevert(FolioRiskAccount.StalePolicy.selector);
        _fill(false, 1, 1, P, P);
        account.revoke();
        next.session = SESSION;
        account.configure(next);
        vm.expectRevert(FolioRiskAccount.Pending.selector);
        account.activate();
        vm.warp(account.activateAfter());
        account.activate();
        vm.expectRevert(FolioRiskAccount.StalePolicy.selector);
        _fill(false, 1, 1, P, P);
        venue.fill(account, SESSION, false, 1, 1, P, P, 4);
        require(account.lifetimeUsed() == 200e6);
    }

    function testImmediateRevocationDeletesQueuedWideningAndDeniesOldOrders() public {
        FolioRiskAccount.Policy memory next = _policy();
        next.perOrderLimit = 400e6;
        account.configure(next);
        account.revoke();
        require(account.activateAfter() == 0 && account.policyVersion() == 2);
        vm.warp(block.timestamp + 1 days);
        vm.expectRevert(FolioRiskAccount.Pending.selector);
        account.activate();
        vm.expectRevert(FolioRiskAccount.StalePolicy.selector);
        _fill(true, 1, 1, P, P);
        vm.expectRevert(FolioRiskAccount.Unauthorized.selector);
        venue.fill(account, SESSION, true, 1, 1, P, P, 2);
    }

    function testPermissionlessCheckpointCapturesPeakAndVoidsLegacyPurchase() public {
        legacy.deposit(true, 10e18);
        _mark(120);
        vm.prank(address(0xa));
        legacy.checkpoint();
        require(legacy.highWatermark() == 2_200e6);
        _public(true, 1);
        _mark(90);
        vm.prank(address(0xa));
        (, bool stopped) = legacy.checkpoint();
        require(stopped && !market.getOrder(0).open);
        _public(false, 1);
        require(market.getOrder(0).open && !market.getOrder(0).buy);
    }

    function testRejectedMarketSubmissionRollsBackChargeAndExpiryIsStrict() public {
        publicEpoch = 99;
        vm.expectRevert();
        _public(true, 1);
        require(legacy.dailyUsed() == 0 && legacy.lifetimeUsed() == 0);
        vm.warp(14 days);
        vm.expectRevert(FolioRiskAccount.Unauthorized.selector);
        _fill(false, 1, 1, P, P);
    }

    function testFuzzPrivateGrossChargeBoundsRealizedSale(uint64 price, uint64 limit) public {
        price = uint64(1 + uint256(price) % 150e6);
        limit = uint64(1 + uint256(limit) % price);
        _fill(false, 2, 1, limit, price);
        require(account.dailyUsed() >= price && account.lifetimeUsed() >= price);
    }
}

contract FolioRiskAccountPrivateIntegrationTest {
    RiskVm private constant vm = RiskVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant RISK_SESSION_KEY = 123;
    uint256 private constant BUY_SESSION_KEY = 456;
    uint256 private constant SELL_SESSION_KEY = 789;
    uint64 private constant P = 100e6;
    address private constant BUYER = address(0xB);
    address private constant SELLER = address(0xA);
    FolioPrivateMarket private market;
    FolioRiskAccount private seller;

    function setUp() public {
        vm.warp(8 days);
        StockFixture stock = new StockFixture();
        DevToken cash = new DevToken("Cash", "CASH", 6);
        FeedFixture stockFeed = new FeedFixture(8, 100e8, block.timestamp);
        FeedFixture cashFeed = new FeedFixture(8, 1e8, block.timestamp);
        vm.mockCall(address(stock), abi.encodeWithSignature("paused()"), abi.encode(false));
        vm.mockCall(address(cash), abi.encodeWithSignature("paused()"), abi.encode(false));
        vm.mockCall(address(stock), abi.encodeWithSignature("ACCESS_CONTROLLED_REGISTRY()"), abi.encode(address(stock)));
        vm.mockCall(address(stock), abi.encodePacked(bytes4(keccak256("isBlocked(address)"))), abi.encode(false));
        vm.mockCall(address(cash), abi.encodePacked(bytes4(keccak256("isFrozen(address)"))), abi.encode(false));
        market = new FolioPrivateMarket(
            address(this), address(stock), address(cash), address(stockFeed), address(cashFeed), 300, 300, 200
        );
        uint64 expiry = uint64(block.timestamp + 1 days);
        seller = new FolioRiskAccount(
            address(this),
            address(market),
            address(market).codehash,
            FolioRiskAccount.Policy(vm.addr(RISK_SESSION_KEY), 110e6, 110e6, 110e6, 1000, expiry)
        );
        stock.faucet(1e18);
        stock.approve(address(seller), 1e18);
        seller.deposit(true, 1e18);

        vm.startPrank(BUYER);
        cash.faucet(204e6);
        cash.approve(address(market), 204e6);
        market.deposit(false, 204e6);
        market.setMandate(vm.addr(BUY_SESSION_KEY), true, expiry, 204e6, 204e6);
        vm.stopPrank();
        vm.startPrank(SELLER);
        stock.faucet(1e18);
        stock.approve(address(market), 1e18);
        market.deposit(true, 1e18);
        market.setMandate(vm.addr(SELL_SESSION_KEY), false, expiry, 1, 1);
        vm.stopPrank();
    }

    function _entry(address principal, uint256 key, bool buy, uint64 lots, uint64 limit, bytes32 id)
        private
        view
        returns (FolioPrivateMarket.SignedOrder memory)
    {
        FolioPrivateMarket.Order memory o = FolioPrivateMarket.Order(
            principal, vm.addr(key), buy, lots, limit, 1, 1, uint64(block.timestamp + 120), id
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, market.orderHash(o));
        return FolioPrivateMarket.SignedOrder(o, abi.encodePacked(r, s, v));
    }

    function _book(bytes32 id) private view returns (FolioPrivateMarket.SignedOrder[] memory book) {
        book = new FolioPrivateMarket.SignedOrder[](3);
        book[0] = _entry(BUYER, BUY_SESSION_KEY, true, 2, 102e6, id);
        book[1] = _entry(address(seller), RISK_SESSION_KEY, false, 1, 90e6, id);
        book[2] = _entry(SELLER, SELL_SESSION_KEY, false, 1, 102e6, id);
    }

    function testPrivateVenueSignsAndSettlesAboveLimitWithActualRiskAccount() public {
        bytes32 id = keccak256("private sale");
        FolioPrivateMarket.SignedOrder[] memory book = _book(id);
        market.checkOrder(book[1].order, book[1].signature);
        market.executeBatch(id, book);
        (uint256 shares, uint256 proceeds,,) = market.balanceOf(address(seller));
        require(shares == 0 && proceeds == 102e6);
        require(seller.dailyUsed() == proceeds && seller.lifetimeUsed() == proceeds);
        (shares,,,) = market.balanceOf(BUYER);
        require(shares == 2e18);
    }

    function testRevocationAfterPreflightInvalidatesSignatureAndEntireBatch() public {
        bytes32 id = keccak256("revoked batch");
        FolioPrivateMarket.SignedOrder[] memory book = _book(id);
        market.checkOrder(book[1].order, book[1].signature);
        seller.revoke();
        vm.expectRevert(FolioRiskAccount.StalePolicy.selector);
        market.executeBatch(id, book);
        require(!market.usedBatch(id) && !market.usedNonce(BUYER, vm.addr(BUY_SESSION_KEY), 1, 1));
        require(seller.dailyUsed() == 0);
    }
}
