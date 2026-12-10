// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {DevToken} from "../src/DevToken.sol";
import {FolioBatchMarket} from "../src/FolioBatchMarket.sol";

interface Vm {
    function prank(address sender) external;
    function startPrank(address sender) external;
    function stopPrank() external;
    function warp(uint256 timestamp) external;
    function expectRevert(bytes4 selector) external;
    function mockCall(address target, bytes calldata data, bytes calldata result) external;
    function clearMockedCalls() external;
}

contract FolioBatchMarketTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant BUYER = address(0xB1);
    address private constant BIDDER = address(0xB2);
    address private constant SELLER = address(0xA1);
    address private constant ASKER = address(0xA2);
    address private constant THIRD = address(0xC1);
    uint64 private constant M = 1_000_000;
    DevToken private base;
    DevToken private quote;
    FolioBatchMarket private market;

    function setUp() public {
        base = new DevToken("Development Stock", "devSTK", 18);
        quote = new DevToken("Development Cash", "devCASH", 6);
        market = new FolioBatchMarket(address(base), address(quote), 60);
        _fund(BUYER, false, 1000 * M);
        _fund(SELLER, true, 100e18);
        _grant(BUYER, BIDDER, true, 500 * M, 600 * M);
        _grant(SELLER, ASKER, false, 50, 60);
    }

    function testCustodyShortfallReleasesOrdersAndPreservesHealthyWithdrawals() public {
        _bid(1, 100 * M);
        _ask(1, 100 * M);
        require(market.baseLiability() == 100e18 && market.quoteLiability() == 1000 * M);
        vm.mockCall(address(base), abi.encodeWithSelector(base.balanceOf.selector, address(market)), abi.encode(99e18));
        (uint64 price, uint256 matched) = market.preview();
        require(price == 0 && matched == 0);
        vm.startPrank(SELLER);
        vm.expectRevert(FolioBatchMarket.CustodyShortfall.selector);
        market.withdraw(true, 1 ether);
        vm.expectRevert(FolioBatchMarket.CustodyShortfall.selector);
        market.deposit(true, 1 ether);
        vm.stopPrank();
        vm.startPrank(ASKER);
        vm.expectRevert(FolioBatchMarket.CustodyShortfall.selector);
        market.submitOrder(1, 1, SELLER, false, 1, 100 * M);
        vm.stopPrank();
        _clear();
        _balance(SELLER, 100e18, 0, 0, 0);
        _balance(BUYER, 0, 1000 * M, 0, 0);
        vm.prank(BUYER);
        market.withdraw(false, 1000 * M);
        require(market.quoteLiability() == 0);
        vm.clearMockedCalls();
        vm.prank(SELLER);
        market.withdraw(true, 100e18);
        require(market.baseLiability() == 0);
    }

    function _fund(address user, bool isBase, uint256 amount) private {
        DevToken token = isBase ? base : quote;
        vm.startPrank(user);
        token.faucet(amount);
        token.approve(address(market), amount);
        market.deposit(isBase, amount);
        vm.stopPrank();
    }

    function _grant(address owner, address agent, bool buy, uint128 max, uint128 total) private {
        vm.prank(owner);
        market.setMandate(agent, buy, uint64(block.timestamp + 10 days), max, total);
    }

    function _order(address owner, address agent, bool buy, uint64 lots, uint64 price) private returns (uint64) {
        (uint64 version,,,,,,) = market.mandateOf(owner, agent);
        uint64 epoch = market.epoch();
        vm.prank(agent);
        return market.submitOrder(epoch, version, owner, buy, lots, price);
    }

    function _bid(uint64 lots, uint64 price) private returns (uint64) {
        return _order(BUYER, BIDDER, true, lots, price);
    }

    function _ask(uint64 lots, uint64 price) private returns (uint64) {
        return _order(SELLER, ASKER, false, lots, price);
    }

    function _clear() private {
        vm.warp(market.closesAt());
        uint64 epoch = market.epoch();
        vm.prank(THIRD);
        market.clear(epoch);
    }

    function _balance(address owner, uint256 stock, uint256 cash, uint256 lockedStock, uint256 lockedCash)
        private
        view
    {
        (uint256 a, uint256 b, uint256 c, uint256 d) = market.balanceOf(owner);
        require(a == stock && b == cash && c == lockedStock && d == lockedCash, "balance");
    }

    function _usage(address owner, address agent, uint128 spent, uint128 reserved) private view {
        (,,,,, uint128 a, uint128 b) = market.mandateOf(owner, agent);
        require(a == spent && b == reserved, "usage");
    }

    function _result(uint64 id, uint64 price, uint256 lots) private view {
        (uint64 a, uint64 b, uint256 c) = market.lastResult();
        require(id == a && price == b && lots == c, "result");
    }

    function testTwoFundedOwnersPartialUniformPriceWithdrawAndConservation() public {
        _bid(5, 35 * M);
        _ask(2, 25 * M);
        _ask(2, 30 * M);
        _balance(BUYER, 0, 825 * M, 0, 175 * M);
        _balance(SELLER, 96e18, 0, 4e18, 0);
        _usage(BUYER, BIDDER, 0, 175 * M);
        (uint64 price, uint256 lots) = market.preview();
        require(price == 30 * M && lots == 4);
        _clear();
        _result(1, 30 * M, 4);
        _balance(BUYER, 4e18, 880 * M, 0, 0);
        _balance(SELLER, 96e18, 120 * M, 0, 0);
        _usage(BUYER, BIDDER, 120 * M, 0);
        _usage(SELLER, ASKER, 4, 0);
        // Agents cannot withdraw owners' escrow.
        vm.prank(BIDDER);
        vm.expectRevert(FolioBatchMarket.InsufficientBalance.selector);
        market.withdraw(true, 1e18);
        vm.startPrank(BUYER);
        market.withdraw(true, 4e18);
        market.withdraw(false, 880 * M);
        vm.stopPrank();
        vm.startPrank(SELLER);
        market.withdraw(true, 96e18);
        market.withdraw(false, 120 * M);
        vm.stopPrank();
        require(base.balanceOf(BUYER) == 4e18 && base.balanceOf(SELLER) == 96e18);
        require(quote.balanceOf(BUYER) == 880 * M && quote.balanceOf(SELLER) == 120 * M);
        require(base.balanceOf(address(market)) == 0 && quote.balanceOf(address(market)) == 0);
        require(market.orderCount() == 0 && market.epoch() == 2);
    }

    function testPricePriorityThenProRataRoundingTieAfterSlotReuse() public {
        address early = address(0xD1);
        address late = address(0xD2);
        _fund(early, false, 100 * M);
        _fund(late, false, 100 * M);
        _grant(early, early, true, 100 * M, 100 * M);
        _grant(late, late, true, 100 * M, 100 * M);
        uint64 cancelled = _bid(1, 9 * M);
        _order(early, early, true, 2, 10 * M);
        vm.prank(BIDDER);
        market.cancelOrder(1, cancelled);
        _order(late, late, true, 2, 10 * M); // reuses slot zero
        _bid(1, 20 * M);
        _ask(4, 5 * M);
        _clear();
        _result(1, 5 * M, 4);
        _balance(BUYER, 1e18, 995 * M, 0, 0);
        _balance(early, 2e18, 90 * M, 0, 0);
        _balance(late, 1e18, 95 * M, 0, 0);
    }

    function testPartialSellTierUsesProportionalLotsAndLargestRemainder() public {
        _fund(THIRD, true, 10e18);
        _grant(THIRD, THIRD, false, 10, 10);
        _ask(3, 9 * M);
        _order(THIRD, THIRD, false, 7, 9 * M);
        _bid(4, 12 * M);
        _clear();
        _result(1, 9 * M, 4);
        // 1.2 and 2.8 lots round to 1 and 3. The later order wins the residual lot.
        _balance(SELLER, 99e18, 9 * M, 0, 0);
        _balance(THIRD, 7e18, 27 * M, 0, 0);
    }

    function testNoCrossRefundsAllAndEmptyEpochAdvances() public {
        _bid(5, 9 * M);
        _ask(2, 10 * M);
        _clear();
        _result(1, 0, 0);
        _balance(BUYER, 0, 1000 * M, 0, 0);
        _balance(SELLER, 100e18, 0, 0, 0);
        _usage(BUYER, BIDDER, 0, 0);
        _usage(SELLER, ASKER, 0, 0);
        _clear();
        _result(2, 0, 0);
    }

    function testCapReservationsActualSpendAndAvailableCash() public {
        _grant(BUYER, BIDDER, true, 50 * M, 80 * M);
        uint64 id = _bid(5, 10 * M);
        vm.startPrank(BIDDER);
        vm.expectRevert(FolioBatchMarket.CapExceeded.selector);
        market.submitOrder(1, 2, BUYER, true, 6, 10 * M);
        vm.expectRevert(FolioBatchMarket.CapExceeded.selector);
        market.submitOrder(1, 2, BUYER, true, 4, 10 * M);
        market.cancelOrder(1, id);
        vm.stopPrank();
        _usage(BUYER, BIDDER, 0, 0);
        _bid(4, 10 * M);
        _bid(4, 10 * M);
        _ask(7, 9 * M);
        _clear();
        _usage(BUYER, BIDDER, 63 * M, 0);
        _bid(1, 17 * M);
        vm.prank(BIDDER);
        vm.expectRevert(FolioBatchMarket.CapExceeded.selector);
        market.submitOrder(2, 2, BUYER, true, 1, 1);
        _grant(BUYER, BIDDER, true, 2000 * M, 2000 * M);
        vm.prank(BIDDER);
        vm.expectRevert(FolioBatchMarket.InsufficientBalance.selector);
        market.submitOrder(2, 3, BUYER, true, 1, 1000 * M);
    }

    function testExpiryAtCutoffAndPermissionlessExpiredRelease() public {
        uint64 cutoff = market.closesAt();
        vm.prank(SELLER);
        market.setMandate(ASKER, false, cutoff, 10, 10);
        uint64 id = _ask(4, 10 * M);
        _bid(4, 10 * M);
        vm.warp(cutoff);
        (uint64 price, uint256 lots) = market.preview();
        require(price == 0 && lots == 0);
        vm.prank(THIRD);
        market.cancelOrder(1, id);
        _balance(SELLER, 100e18, 0, 0, 0);
        market.clear(1);
        _result(1, 0, 0);
        _balance(BUYER, 0, 1000 * M, 0, 0);
        vm.prank(ASKER);
        vm.expectRevert(FolioBatchMarket.Unauthorized.selector);
        market.submitOrder(2, 2, SELLER, false, 1, 10 * M);
    }

    function testRevocationAndReplacementReleaseAllAndBindOldSignatures() public {
        _ask(3, M);
        _ask(4, M);
        vm.prank(SELLER);
        market.revokeMandate(ASKER);
        _balance(SELLER, 100e18, 0, 0, 0);
        _grant(SELLER, ASKER, false, 10, 10);
        vm.prank(ASKER);
        vm.expectRevert(FolioBatchMarket.Unauthorized.selector);
        market.submitOrder(1, 1, SELLER, false, 1, M);
        _ask(3, M);
        _grant(SELLER, ASKER, false, 20, 20);
        _balance(SELLER, 100e18, 0, 0, 0);
        _bid(6, M);
        _clear();
        _result(1, 0, 0);
        vm.prank(ASKER);
        vm.expectRevert(FolioBatchMarket.StaleEpoch.selector);
        market.submitOrder(1, 4, SELLER, false, 1, M);
    }

    function testFirstValidOrderRestartsAnElapsedUnusedWindow() public {
        uint64 oldCutoff = market.closesAt();
        vm.warp(oldCutoff + 1 days);
        vm.expectRevert(FolioBatchMarket.Unauthorized.selector);
        market.submitOrder(1, 1, BUYER, true, 1, M);
        require(market.closesAt() == oldCutoff);
        uint64 id = _bid(1, M);
        uint64 activeCutoff = market.closesAt();
        require(market.epoch() == 1 && id == 1 && activeCutoff == oldCutoff + 1 days + 60);
        _result(0, 0, 0);
        vm.prank(BIDDER);
        market.cancelOrder(1, id);
        vm.warp(activeCutoff);
        vm.prank(ASKER);
        vm.expectRevert(FolioBatchMarket.WindowClosed.selector);
        market.submitOrder(1, 1, SELLER, false, 1, M);
        market.clear(1);
        _result(1, 0, 0);
    }

    function testAuthorizationWindowAndLockedWithdrawal() public {
        vm.expectRevert(FolioBatchMarket.Unauthorized.selector);
        market.submitOrder(1, 1, BUYER, true, 1, M);
        vm.prank(BIDDER);
        vm.expectRevert(FolioBatchMarket.Unauthorized.selector);
        market.submitOrder(1, 1, BUYER, false, 1, M);
        uint64 id = _ask(50, M);
        vm.expectRevert(FolioBatchMarket.Unauthorized.selector);
        market.cancelOrder(1, id);
        vm.prank(SELLER);
        vm.expectRevert(FolioBatchMarket.InsufficientBalance.selector);
        market.withdraw(true, 51e18);
        vm.expectRevert(FolioBatchMarket.WindowOpen.selector);
        market.clear(1);
        vm.warp(market.closesAt());
        vm.prank(ASKER);
        vm.expectRevert(FolioBatchMarket.WindowClosed.selector);
        market.cancelOrder(1, id);
        vm.prank(BIDDER);
        vm.expectRevert(FolioBatchMarket.WindowClosed.selector);
        market.submitOrder(1, 1, BUYER, true, 1, M);
        market.clear(1);
        vm.expectRevert(FolioBatchMarket.StaleEpoch.selector);
        market.clear(1);
    }

    function testFullBookUsesBoundedGasAndRecyclesSlots() public {
        uint64 first = _bid(1, 1);
        for (uint64 i = 2; i <= 16; ++i) {
            _bid(1, i);
        }
        for (uint64 i = 1; i <= 16; ++i) {
            _ask(1, 17 - i);
        }
        vm.prank(BIDDER);
        vm.expectRevert(FolioBatchMarket.BookFull.selector);
        market.submitOrder(1, 1, BUYER, true, 1, 15);
        vm.prank(BUYER);
        market.cancelOrder(1, first);
        uint64 replacement = _bid(1, 17);
        require(replacement == 33 && market.getOrder(0).id == replacement);
        vm.prank(BIDDER);
        vm.expectRevert(FolioBatchMarket.UnknownOrder.selector);
        market.cancelOrder(1, first);
        vm.warp(market.closesAt());
        uint256 beforeGas = gasleft();
        market.clear(1);
        require(beforeGas - gasleft() < 5_000_000, "32 orders clear gas");
        _result(1, 9, 9);
    }

    function testFullBookDistinctOwnersWithThirtyResidualLots() public {
        for (uint160 i = 1; i <= 31; ++i) {
            address trader = address(10_000 + i);
            _fund(trader, false, M);
            _grant(trader, trader, true, M, M);
            _order(trader, trader, true, 1, M);
        }
        _ask(30, M);
        vm.warp(market.closesAt());
        uint256 beforeGas = gasleft();
        market.clear(1);
        require(beforeGas - gasleft() < 5_000_000, "32 owners clear gas");
        _result(1, M, 30);
        for (uint160 i = 1; i <= 30; ++i) {
            _balance(address(10_000 + i), 1e18, 0, 0, 0);
        }
        _balance(address(10_031), 0, M, 0, 0);
    }

    // Compare clearing with independent enumeration of uniform integer prices.
    function testFuzzClearsMaximumVolumeAtLowestPrice(uint64 seed) public {
        uint64[8] memory quantities;
        uint64[8] memory limits;
        for (uint256 i; i < quantities.length; ++i) {
            uint256 sample = uint256(keccak256(abi.encode(seed, i)));
            quantities[i] = uint64(sample % 5 + 1);
            limits[i] = uint64((sample >> 8) % 20 + 1);
            if (i < 4) _bid(quantities[i], limits[i]);
            else _ask(quantities[i], limits[i]);
        }
        uint256 best;
        uint64 bestPrice;
        for (uint64 p = 1; p <= 20; ++p) {
            uint256 demand;
            uint256 supply;
            for (uint256 i; i < 4; ++i) {
                if (limits[i] >= p) demand += quantities[i];
            }
            for (uint256 i = 4; i < 8; ++i) {
                if (limits[i] <= p) supply += quantities[i];
            }
            uint256 v = demand < supply ? demand : supply;
            if (v > best) {
                best = v;
                bestPrice = p;
            }
        }
        _clear();
        _result(1, bestPrice, best);
        _balance(BUYER, best * 1e18, 1000 * M - best * bestPrice, 0, 0);
        _balance(SELLER, (100 - best) * 1e18, best * bestPrice, 0, 0);
    }
}
