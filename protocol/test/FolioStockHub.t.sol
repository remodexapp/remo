// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {FolioStockHub as Hub} from "../src/FolioStockHub.sol";
import {FolioStockRiskAccount as Account} from "../src/FolioStockRiskAccount.sol";
import {PrivateToken} from "./FolioPrivateMarket.t.sol";
import {FeedFixture} from "./GuardedFolioBatchMarket.t.sol";
import {RiskVm} from "./FolioRiskAccount.t.sol";

contract FolioStockHubTest {
    RiskVm private constant vm = RiskVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint64 private constant PRICE = 100e6;
    uint256 private constant OP = 101;
    uint256 private constant BID = 102;
    uint256 private constant ASK = 103;
    address private constant BUYER = address(0xb);
    address private constant SELLER = address(0xa);
    bytes32 private constant ID = keccak256("auction");
    Hub hub;
    address a;
    address b;
    PrivateToken cash;
    FeedFixture feed;

    function setUp() public {
        vm.warp(10 days);
        a = address(new PrivateToken(18));
        b = address(new PrivateToken(18));
        cash = new PrivateToken(6);
        feed = new FeedFixture(8, 100e8, block.timestamp);
        Hub.MarketConfig[] memory markets = new Hub.MarketConfig[](2);
        markets[0] = Hub.MarketConfig(a, address(feed), vm.addr(OP));
        markets[1] = Hub.MarketConfig(b, address(feed), vm.addr(OP));
        hub = new Hub(address(cash), address(new FeedFixture(8, 1e8, block.timestamp)), markets);
        _fund(a);
        _fund(b);
    }

    function _fund(address stock) private {
        vm.startPrank(BUYER);
        cash.faucet(250e6);
        cash.approve(address(hub), 250e6);
        hub.deposit(stock, false, 250e6);
        hub.setMandate(stock, vm.addr(BID), true, uint64(block.timestamp + 1 days), 210e6, 250e6);
        vm.stopPrank();
        vm.startPrank(SELLER);
        PrivateToken(stock).faucet(2e18);
        PrivateToken(stock).approve(address(hub), 2e18);
        hub.deposit(stock, true, 2e18);
        hub.setMandate(stock, vm.addr(ASK), false, uint64(block.timestamp + 1 days), 2, 2);
        vm.stopPrank();
    }

    function _sign(uint256 key, bytes32 digest) private pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _entry(address stock, address owner, uint256 key, bool buy)
        private
        view
        returns (Hub.SignedOrder memory e)
    {
        e.order = Hub.Order(owner, vm.addr(key), buy, buy ? 2 : 1, PRICE, 1, 7, uint64(block.timestamp + 1 hours), ID);
        e.signature = _sign(key, hub.orderHash(stock, e.order));
    }

    function _book(address stock) private view returns (Hub.SignedOrder[] memory entries) {
        entries = new Hub.SignedOrder[](2);
        entries[0] = _entry(stock, BUYER, BID, true);
        entries[1] = _entry(stock, SELLER, ASK, false);
    }

    function _clear(address stock, Hub.SignedOrder[] memory entries) private {
        vm.prank(vm.addr(OP));
        hub.executeBatch(stock, ID, entries);
    }

    function testRegistrationIsAppendOnlyAndScopedToOwner() public {
        require(hub.owner() == address(this));
        Hub.MarketConfig[] memory extra = new Hub.MarketConfig[](1);
        address c = address(new PrivateToken(18));
        extra[0] = Hub.MarketConfig(c, address(feed), address(this));
        vm.prank(BUYER);
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.registerMarkets(extra);
        vm.expectRevert(Hub.InvalidConfig.selector);
        hub.deposit(c, false, 1);
        hub.registerMarkets(extra);
        require(address(hub.base(c)) == c && address(hub.quote(c)) == address(cash));
        require(hub.operator(c) == address(this) && address(hub.baseUsdFeed(c)) == address(feed));
        require(hub.baseMaxAge(c) == 3600 && hub.quoteMaxAge(c) == 86400 && hub.maxDeviationBps(c) == 100);
        extra[0].operator = BUYER;
        vm.expectRevert(Hub.InvalidConfig.selector);
        hub.registerMarkets(extra);
        Hub.SignedOrder[] memory entries = _book(a);
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.executeBatch(a, ID, entries);
    }

    function testOrdersAndOperatorAuthorizationBoundToStockWhenOperatorAndBookMatch() public {
        Hub.SignedOrder[] memory entries = _book(a);
        require(hub.orderHash(a, entries[0].order) != hub.orderHash(b, entries[0].order));
        hub.checkOrder(a, entries[0].order, entries[0].signature);
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.checkOrder(b, entries[0].order, entries[0].signature);
        bytes memory auth = _sign(OP, hub.batchAuthorizationHash(a, ID, entries));
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.executeAuthorizedBatch(b, ID, entries, auth);
        hub.executeAuthorizedBatch(a, ID, entries, auth);
        vm.expectRevert(Hub.InvalidOrder.selector);
        hub.executeAuthorizedBatch(a, ID, entries, auth);
        require(!hub.usedBatch(b, ID) && !hub.usedNonce(b, BUYER, vm.addr(BID), 1, 7));
        _clear(b, _book(b));
        require(hub.usedBatch(a, ID) && hub.usedBatch(b, ID));
    }

    function testPartialFillAndScopedWithdrawalsConserveSharedCustody() public {
        _clear(a, _book(a));
        (uint256 baseFree, uint256 quoteFree,,) = hub.balanceOf(a, BUYER);
        require(baseFree == 1e18 && quoteFree == 150e6);
        (baseFree, quoteFree,,) = hub.balanceOf(b, BUYER);
        require(baseFree == 0 && quoteFree == 250e6);
        vm.startPrank(BUYER);
        vm.expectRevert();
        hub.withdraw(b, true, 1e18);
        vm.expectRevert();
        hub.withdraw(a, false, 151e6);
        hub.withdraw(a, true, 1e18);
        hub.withdraw(b, false, 250e6);
        vm.stopPrank();
        vm.prank(SELLER);
        hub.withdraw(a, false, PRICE);
        require(hub.baseLiability(a) == 1e18 && hub.baseLiability(b) == 2e18);
        require(hub.quoteLiability(a) == 150e6 && hub.quoteLiability(b) == 0);
        require(hub.totalQuoteLiability() == 150e6 && cash.balanceOf(address(hub)) == 150e6);
        require(cash.balanceOf(BUYER) == 250e6 && PrivateToken(a).balanceOf(BUYER) == 1e18);
    }

    function testCashShortfallUsesGlobalLiability() public {
        vm.mockCall(address(cash), abi.encodeWithSignature("balanceOf(address)", address(hub)), abi.encode(499e6));
        Hub.SignedOrder[] memory entries = _book(a);
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.checkOrder(a, entries[0].order, entries[0].signature);
        vm.prank(BUYER);
        vm.expectRevert(Hub.TransferFailed.selector);
        hub.withdraw(b, false, 1);
    }

    function testStockPauseAndOraclePauseOnlyStopThatStock() public {
        Hub.SignedOrder[] memory entries = _book(a);
        vm.mockCall(a, abi.encodeWithSignature("oraclePaused()"), abi.encode(true));
        vm.expectRevert(Hub.OracleUnavailable.selector);
        hub.checkOrder(a, entries[0].order, entries[0].signature);
        vm.mockCall(a, abi.encodeWithSignature("paused()"), abi.encode(true));
        vm.prank(vm.addr(OP));
        vm.expectRevert(Hub.Unauthorized.selector);
        hub.executeBatch(a, ID, entries);
        _clear(b, _book(b));
        require(!hub.usedBatch(a, ID) && hub.usedBatch(b, ID));
    }

    function testCancelAndRevokeDoNotChangeOtherStock() public {
        address agent = vm.addr(BID);
        vm.prank(BUYER);
        hub.cancelIntent(a, BUYER, agent, 1, 7);
        require(hub.usedNonce(a, BUYER, agent, 1, 7) && !hub.usedNonce(b, BUYER, agent, 1, 7));
        vm.prank(BUYER);
        hub.revokeMandate(a, agent);
        (uint64 va,,,,,,) = hub.mandateOf(a, BUYER, agent);
        (uint64 vb,,,,,,) = hub.mandateOf(b, BUYER, agent);
        require(va == 2 && vb == 1);
        _clear(b, _book(b));
    }

    function _account(address stock) private returns (Account) {
        return new Account(
            address(this),
            address(hub),
            stock,
            address(hub).codehash,
            Account.Policy(vm.addr(ASK), 110e6, 110e6, 110e6, 1000, uint64(block.timestamp + 1 days))
        );
    }

    function testRiskAccountPinnedToOneStockAndOneHub() public {
        Account seller = _account(a);
        require(seller.marketId() == a && address(seller.market()) == address(hub));
        require(address(seller.base()) == a && seller.settlementProtected());
        require(hub.riskAccount(a, address(seller)) && !hub.riskAccount(b, address(seller)));
        address session = vm.addr(ASK);
        vm.expectRevert(Account.Unauthorized.selector);
        seller.authorizePrivateOrder(a, session, false, 1, 1, PRICE, PRICE, 1);
        vm.prank(address(hub));
        vm.expectRevert(Account.InvalidMarket.selector);
        seller.authorizePrivateOrder(b, session, false, 1, 1, PRICE, PRICE, 1);
        vm.expectRevert(Account.InvalidMarket.selector);
        seller.checkPrivateOrder(b, session, false, 1, PRICE, 1);
        vm.prank(session);
        vm.expectRevert(Account.Unauthorized.selector);
        seller.withdraw(true, 1);
        require(seller.lifetimeUsed() == 0);
    }

    function testRiskFillAndRevocationAreIsolated() public {
        Account sellerA = _account(a);
        Account sellerB = _account(b);
        PrivateToken(a).faucet(1e18);
        PrivateToken(a).approve(address(sellerA), 1e18);
        sellerA.deposit(true, 1e18);
        PrivateToken(b).faucet(1e18);
        PrivateToken(b).approve(address(sellerB), 1e18);
        sellerB.deposit(true, 1e18);
        Hub.SignedOrder[] memory entriesA = _book(a);
        entriesA[1] = _entry(a, address(sellerA), ASK, false);
        hub.checkOrder(a, entriesA[1].order, entriesA[1].signature);
        sellerA.revoke();
        vm.prank(vm.addr(OP));
        vm.expectRevert(Account.StalePolicy.selector);
        hub.executeBatch(a, ID, entriesA);
        require(!hub.usedNonce(a, BUYER, vm.addr(BID), 1, 7));
        Hub.SignedOrder[] memory entriesB = _book(b);
        entriesB[1] = _entry(b, address(sellerB), ASK, false);
        _clear(b, entriesB);
        require(sellerB.lifetimeUsed() == PRICE && sellerA.lifetimeUsed() == 0);
        sellerA.withdraw(true, 1e18);
        sellerB.withdraw(false, PRICE);
        require(PrivateToken(a).balanceOf(address(this)) == 1e18 && cash.balanceOf(address(this)) == PRICE);
    }
}
