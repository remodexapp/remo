// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {FolioPrivateMarket as Market} from "../src/FolioPrivateMarket.sol";
import {DevToken} from "../src/DevToken.sol";
import {FeedFixture} from "./GuardedFolioBatchMarket.t.sol";

interface PrivateVm {
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function expectRevert(bytes4) external;
    function warp(uint256) external;
}

contract PrivateToken is DevToken {
    bool public paused;
    bool public oraclePaused;
    mapping(address => bool) public isBlocked;
    mapping(address => bool) public isFrozen;
    constructor(uint8 d) DevToken("Fixture", "FIX", d) {}

    function ACCESS_CONTROLLED_REGISTRY() external view returns (address) {
        return address(this);
    }
}

contract FolioPrivateMarketTest {
    PrivateVm constant vm = PrivateVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address constant B = address(0x1111);
    address constant S = address(0x2222);
    bytes32 constant ID = keccak256("closed window");
    Market m;
    PrivateToken stock;
    PrivateToken cash;
    FeedFixture stockFeed;
    FeedFixture cashFeed;

    function setUp() public {
        vm.warp(100_000);
        stock = new PrivateToken(18);
        cash = new PrivateToken(6);
        stockFeed = new FeedFixture(8, 100e8, block.timestamp);
        cashFeed = new FeedFixture(8, 1e8, block.timestamp);
        m = _market();
        address bidder = vm.addr(101);
        address asker = vm.addr(102);
        vm.startPrank(B);
        cash.faucet(500e6);
        cash.approve(address(m), 500e6);
        m.deposit(false, 500e6);
        m.setMandate(bidder, true, 102000, 250e6, 300e6);
        vm.stopPrank();
        vm.startPrank(S);
        stock.faucet(3e18);
        stock.approve(address(m), 3e18);
        m.deposit(true, 3e18);
        m.setMandate(asker, false, 102000, 3, 3);
        vm.stopPrank();
    }

    function _market() private returns (Market) {
        return new Market(
            address(this), address(stock), address(cash), address(stockFeed), address(cashFeed), 3600, 86400, 100
        );
    }

    function _order(bool buy, uint64 lots, uint64 price, uint64 nonce)
        private
        returns (Market.SignedOrder memory signed)
    {
        uint256 key = buy ? 101 : 102;
        signed.order = Market.Order(buy ? B : S, vm.addr(key), buy, lots, price, 1, nonce, 101000, ID);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, m.orderHash(signed.order));
        signed.signature = abi.encodePacked(r, s, v);
    }

    function _pair() private returns (Market.SignedOrder[] memory orders) {
        orders = new Market.SignedOrder[](2);
        orders[0] = _order(true, 2, 104e6, 1);
        orders[1] = _order(false, 1, 98e6, 1);
    }

    function testSponsorCanOnlyCarryExactOperatorAuthorizedBatchOnce() public {
        m = new Market(
            vm.addr(710), address(stock), address(cash), address(stockFeed), address(cashFeed), 3600, 86400, 100
        );
        address session = vm.addr(101);
        vm.startPrank(B);
        cash.faucet(250e6);
        cash.approve(address(m), 250e6);
        m.deposit(false, 250e6);
        m.setMandate(session, true, 102000, 250e6, 300e6);
        vm.stopPrank();
        Market.SignedOrder[] memory entries = new Market.SignedOrder[](1);
        entries[0] = _order(true, 1, 100e6, 22);
        bytes32 digest = m.batchAuthorizationHash(ID, entries);
        (uint8 v, bytes32 r, bytes32 sigS) = vm.sign(710, digest);
        bytes memory approval = abi.encodePacked(r, sigS, v);
        vm.expectRevert(Market.Unauthorized.selector);
        m.executeAuthorizedBatch(keccak256("different"), entries, approval);
        entries[0] = _order(true, 2, 100e6, 23);
        vm.expectRevert(Market.Unauthorized.selector);
        m.executeAuthorizedBatch(ID, entries, approval);
        entries[0] = _order(true, 1, 100e6, 22);
        vm.expectRevert(Market.Unauthorized.selector);
        m.executeAuthorizedBatch(ID, entries, entries[0].signature);
        vm.prank(address(0x555));
        m.executeAuthorizedBatch(ID, entries, approval);
        require(m.usedBatch(ID));
        vm.expectRevert(Market.InvalidOrder.selector);
        m.executeAuthorizedBatch(ID, entries, approval);
    }

    function testCrossPartialConservationAndWithdraw() public {
        Market.SignedOrder[] memory orders = _pair();
        m.checkOrder(orders[0].order, orders[0].signature);
        m.executeBatch(ID, orders);
        require(m.usedBatch(ID));
        (uint256 baseFree, uint256 quoteFree,,) = m.balanceOf(B);
        require(baseFree == 1e18 && quoteFree == 401e6);
        (baseFree, quoteFree,,) = m.balanceOf(S);
        require(baseFree == 2e18 && quoteFree == 99e6);
        vm.prank(B);
        m.withdraw(true, 1e18);
        vm.prank(S);
        m.withdraw(false, 99e6);
        require(stock.balanceOf(B) == 1e18 && cash.balanceOf(S) == 99e6);
        require(m.baseLiability() == 2e18 && m.quoteLiability() == 401e6);
        vm.expectRevert(Market.InvalidOrder.selector);
        m.executeBatch(ID, orders);
    }

    function testRevokeExpiryDomainAndCancellation() public {
        Market.SignedOrder[] memory orders = _pair();
        Market other = _market();
        vm.expectRevert(Market.Unauthorized.selector);
        other.checkOrder(orders[0].order, orders[0].signature);
        vm.prank(B);
        m.cancelIntent(B, orders[0].order.agent, 1, 1);
        vm.expectRevert(Market.AlreadyUsed.selector);
        m.executeBatch(ID, orders);
        orders[0] = _order(true, 1, 100e6, 2);
        vm.prank(B);
        m.revokeMandate(orders[0].order.agent);
        vm.expectRevert(Market.Unauthorized.selector);
        m.executeBatch(ID, orders);
        require(!m.usedBatch(ID));
        vm.warp(101000);
        vm.expectRevert(Market.InvalidOrder.selector);
        m.checkOrder(orders[1].order, orders[1].signature);
    }

    function testReplayedNonceUnauthorizedOperatorAndUnmatched() public {
        Market.SignedOrder[] memory orders = _pair();
        vm.prank(B);
        vm.expectRevert(Market.Unauthorized.selector);
        m.executeBatch(ID, orders);
        orders[1] = orders[0];
        vm.expectRevert(Market.AlreadyUsed.selector);
        m.executeBatch(ID, orders);
        orders[1] = _order(false, 1, 110e6, 3);
        m.executeBatch(ID, orders);
        (uint256 b, uint256 q,,) = m.balanceOf(B);
        require(b == 0 && q == 500e6);
    }

    function testFuzzPriceWithinBandAndLimit(uint64 x, uint64 y) public {
        uint64 bid = 95e6 + x % 10e6;
        uint64 ask = 95e6 + y % 10e6;
        Market.SignedOrder[] memory orders = new Market.SignedOrder[](2);
        orders[0] = _order(true, 1, bid, 1);
        orders[1] = _order(false, 1, ask, 1);
        m.executeBatch(ID, orders);
        (uint256 b, uint256 q,,) = m.balanceOf(B);
        uint256 price = ask < 99e6 ? 99e6 : ask;
        bool cross = bid >= price && price <= 101e6;
        require(b == (cross ? 1e18 : 0) && q == (cross ? 500e6 - price : 500e6));
    }
}
