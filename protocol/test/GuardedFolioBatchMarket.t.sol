// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {GuardedFolioBatchMarket} from "../src/GuardedFolioBatchMarket.sol";
import {DevToken} from "../src/DevToken.sol";

interface GuardVm {
    function warp(uint256 timestamp) external;
    function startPrank(address sender) external;
    function stopPrank() external;
    function prank(address sender) external;
    function mockCall(address target, bytes calldata callData, bytes calldata returnData) external;
}

contract StockFixture is DevToken("Test stock", "STK", 18) {
    bool public oraclePaused;

    function pauseOracle() external {
        oraclePaused = true;
    }
}

contract FeedFixture {
    uint8 public immutable decimals;
    int256 private answer;
    uint256 private started;
    uint256 private updated;
    uint80 private answeredRound = 3;

    constructor(uint8 decimals_, int256 answer_, uint256 timestamp) {
        decimals = decimals_;
        setRound(answer_, timestamp, timestamp, 3);
    }

    function setRound(int256 value, uint256 start, uint256 update, uint80 round) public {
        answer = value;
        started = start;
        updated = update;
        answeredRound = round;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (3, answer, started, updated, answeredRound);
    }
}

contract GuardedFolioBatchMarketTest {
    GuardVm private constant vm = GuardVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant BUYER = address(0xB1);
    address private constant SELLER = address(0xA1);
    uint64 private constant REF = 125e6;
    uint64 private constant BID = 160e6;
    uint32 private constant GRACE = 3600;
    StockFixture private stock;
    DevToken private cash;
    FeedFixture private equityUsd;
    FeedFixture private cashUsd;
    FeedFixture private sequencer;
    GuardedFolioBatchMarket private market;

    function setUp() public {
        vm.warp(2 days);
        stock = new StockFixture();
        cash = new DevToken("Test quote", "CASH", 6);
        equityUsd = new FeedFixture(8, 150e8, block.timestamp);
        cashUsd = new FeedFixture(6, 1_200_000, block.timestamp);
        sequencer = new FeedFixture(0, 0, block.timestamp - GRACE - 1);
        GuardedFolioBatchMarket.GuardConfig memory config = GuardedFolioBatchMarket.GuardConfig(
            address(equityUsd), address(cashUsd), 300, 900, 200, address(sequencer), GRACE
        );
        market = new GuardedFolioBatchMarket(address(stock), address(cash), 60, config);
        vm.startPrank(BUYER);
        cash.faucet(BID);
        cash.approve(address(market), BID);
        market.deposit(false, BID);
        market.setMandate(BUYER, true, uint64(block.timestamp + 3 days), BID, BID);
        market.submitOrder(1, 1, BUYER, true, 1, BID);
        vm.stopPrank();
        vm.startPrank(SELLER);
        stock.faucet(1e18);
        stock.approve(address(market), 1e18);
        market.deposit(true, 1e18);
        market.setMandate(SELLER, false, uint64(block.timestamp + 3 days), 1, 1);
        vm.stopPrank();
    }

    function _ask(uint64 price) private {
        vm.prank(SELLER);
        market.submitOrder(1, 1, SELLER, false, 1, price);
    }

    function _preview(uint64 wantPrice, uint256 wantVolume) private view {
        (uint64 price, uint256 volume) = market.preview();
        require(price == wantPrice && volume == wantVolume, "preview");
    }

    function _refund() private {
        if (block.timestamp < market.closesAt()) vm.warp(market.closesAt());
        _preview(0, 0);
        market.clear(1);
        (uint64 epoch, uint64 price, uint256 lots) = market.lastResult();
        require(epoch == 1 && price == 0 && lots == 0 && market.epoch() == 2 && market.orderCount() == 0, "batch");
        (,,,,, uint128 spent, uint128 reserved) = market.mandateOf(BUYER, BUYER);
        require(spent == 0 && reserved == 0, "buyer release");
        (,,,,, spent, reserved) = market.mandateOf(SELLER, SELLER);
        require(spent == 0 && reserved == 0, "seller release");
        vm.prank(SELLER);
        market.withdraw(true, 1e18);
        vm.prank(BUYER);
        market.withdraw(false, BID);
        require(stock.balanceOf(SELLER) == 1e18 && cash.balanceOf(BUYER) == BID, "withdraw");
    }

    function testHealthyCrossWithDifferentDecimalsSettlesWhenQuoteOffDollar() public {
        _ask(REF);
        require(market.referencePrice() == REF);
        _preview(REF, 1);
        vm.warp(market.closesAt());
        market.clear(1);
        (uint256 stockFree, uint256 cashFree, uint256 lockedStock, uint256 lockedCash) = market.balanceOf(BUYER);
        require(stockFree == 1e18 && cashFree == BID - REF && lockedStock == 0 && lockedCash == 0);
        (, cashFree, lockedStock,) = market.balanceOf(SELLER);
        require(cashFree == REF && lockedStock == 0);
    }

    function testBandEdgesAreInclusive() public view {
        require(market.checkOraclePrice(122_500_000) && market.checkOraclePrice(127_500_000));
        require(!market.checkOraclePrice(122_499_999) && !market.checkOraclePrice(127_500_001));
    }

    function _fundAndOrder(address trader, bool buy, uint64 lots, uint64 limit) private {
        vm.startPrank(trader);
        uint128 cap = buy ? uint128(lots) * limit : uint128(lots);
        uint256 funds = buy ? cap : uint256(lots) * 1e18;
        DevToken token = buy ? cash : stock;
        token.faucet(funds);
        token.approve(address(market), funds);
        market.deposit(!buy, funds);
        market.setMandate(trader, buy, uint64(block.timestamp + 3 days), cap, cap);
        market.submitOrder(1, 1, trader, buy, lots, limit);
        vm.stopPrank();
    }

    function testRoundsFractionalFloorUpAndCeilingDownOnOffPegQuote() public {
        _ask(100e6);
        equityUsd.setRound(150e8 + 1, block.timestamp, block.timestamp, 3);
        require(market.referencePrice() == REF);
        (uint64 floor, uint64 ceiling) = market.oraclePriceBand();
        require(floor == 122_500_001 && ceiling == 127_500_000);
        _preview(floor, 1);
        vm.warp(market.closesAt());
        market.clear(1);
        (uint256 bought, uint256 cashFree,,) = market.balanceOf(BUYER);
        (, uint256 proceeds,,) = market.balanceOf(SELLER);
        require(bought == 1e18 && cashFree == BID - floor && proceeds == floor);
    }

    function testBidOneTickBelowRoundedFloorCannotExecuteAgainstCheapAsk() public {
        vm.startPrank(BUYER);
        market.cancelOrder(1, 1);
        market.submitOrder(1, 1, BUYER, true, 1, 122_500_000);
        vm.stopPrank();
        _ask(100e6);
        equityUsd.setRound(150e8 + 1, block.timestamp, block.timestamp, 3);
        _refund();
    }

    function testMixedBookFillsCompatibleOrdersAndRefundsOthers() public {
        address secondBuyer = address(0xB2);
        address cheapBidder = address(0xB3);
        address secondSeller = address(0xA2);
        address dearSeller = address(0xA3);
        _fundAndOrder(secondBuyer, true, 2, 159e6);
        _fundAndOrder(cheapBidder, true, 2, 120e6);
        _ask(119e6);
        _fundAndOrder(secondSeller, false, 1, REF);
        _fundAndOrder(dearSeller, false, 2, 128e6);
        _preview(REF, 2);
        vm.warp(market.closesAt());
        market.clear(1);
        (uint256 bought, uint256 cashFree,,) = market.balanceOf(BUYER);
        require(bought == 1e18 && cashFree == BID - REF);
        (bought, cashFree,,) = market.balanceOf(secondBuyer);
        require(bought == 1e18 && cashFree == 318e6 - REF);
        (bought, cashFree,,) = market.balanceOf(cheapBidder);
        require(bought == 0 && cashFree == 240e6);
        (uint256 retained, uint256 proceeds,,) = market.balanceOf(dearSeller);
        require(retained == 2e18 && proceeds == 0);
        (, proceeds,,) = market.balanceOf(secondSeller);
        require(proceeds == REF);
    }

    function testFuzzMaximumVolumeAndLowestPriceInsideBand(uint64 seed) public {
        // 0.00015000 USD / 1.20 USD => 125 quote micro-units; inward-rounded band [123, 127].
        equityUsd.setRound(15_000, block.timestamp, block.timestamp, 3);
        vm.prank(BUYER);
        market.cancelOrder(1, 1);
        uint64[8] memory limits;
        uint64[8] memory amounts;
        for (uint256 i; i < 8; ++i) {
            uint256 sample = uint256(keccak256(abi.encode(seed, i)));
            limits[i] = uint64(115 + sample % 21);
            amounts[i] = uint64(1 + (sample >> 16) % 4);
            _fundAndOrder(address(uint160(1000 + i)), i < 4, amounts[i], limits[i]);
        }
        uint256 bestVolume;
        uint64 bestPrice;
        for (uint64 p = 123; p <= 127; ++p) {
            uint256 demand;
            uint256 supply;
            for (uint256 i; i < 4; ++i) {
                if (limits[i] >= p) demand += amounts[i];
                if (limits[i + 4] <= p) supply += amounts[i + 4];
            }
            uint256 executable = demand < supply ? demand : supply;
            if (executable > bestVolume) {
                bestVolume = executable;
                bestPrice = p;
            }
        }
        vm.warp(market.closesAt());
        market.clear(1);
        (, uint64 price, uint256 volume) = market.lastResult();
        require(price == bestPrice && volume == bestVolume);
    }

    function testClearRechecksAfterQuoteChanges() public {
        _ask(REF);
        _preview(REF, 1);
        cashUsd.setRound(900_000, block.timestamp, block.timestamp, 3);
        _refund();
    }

    function testStockOraclePauseRefunds() public {
        _ask(REF);
        stock.pauseOracle();
        _refund();
    }

    function testStaleEquityRefunds() public {
        _ask(REF);
        vm.warp(block.timestamp + 301);
        _refund();
    }

    function testStaleQuoteRefunds() public {
        _ask(REF);
        cashUsd.setRound(1_200_000, block.timestamp - 901, block.timestamp - 901, 3);
        _refund();
    }

    function testFutureObservationRefunds() public {
        _ask(REF);
        cashUsd.setRound(1_200_000, market.closesAt() + 1, market.closesAt() + 1, 3);
        _refund();
    }

    function testIncompletePriceRoundRefunds() public {
        _ask(REF);
        cashUsd.setRound(1_200_000, block.timestamp, block.timestamp, 2);
        _refund();
    }

    function testNegativeAnswerRefunds() public {
        _ask(REF);
        equityUsd.setRound(-1, block.timestamp, block.timestamp, 3);
        _refund();
    }

    function testDenominatorZeroRefunds() public {
        _ask(REF);
        cashUsd.setRound(0, block.timestamp, block.timestamp, 3);
        _refund();
    }

    function testOverflowInOracleArithmeticRefunds() public {
        _ask(REF);
        cashUsd.setRound(type(int256).max, block.timestamp, block.timestamp, 3);
        _refund();
    }

    function testMalformedSourceResponseRefunds() public {
        _ask(REF);
        vm.mockCall(address(stock), abi.encodeWithSignature("oraclePaused()"), hex"01");
        _refund();
    }

    function testUnavailableFeedRefunds() public {
        _ask(REF);
        vm.mockCall(address(equityUsd), abi.encodeWithSignature("latestRoundData()"), "");
        _refund();
    }

    function testUnsupportedFeedPrecisionRefunds() public {
        _ask(REF);
        vm.mockCall(address(cashUsd), abi.encodeWithSignature("decimals()"), abi.encode(uint8(77)));
        _refund();
    }

    function testSequencerDownRefunds() public {
        _ask(REF);
        sequencer.setRound(1, block.timestamp, block.timestamp, 3);
        _refund();
    }

    function testSequencerGraceIncludesEquality() public {
        _ask(REF);
        uint256 sinceUp = market.closesAt() - GRACE;
        sequencer.setRound(0, sinceUp, sinceUp, 3);
        _refund();
    }

    function testSequencerRecoveryAllowsClearAfterGrace() public {
        _ask(REF);
        uint256 sinceUp = block.timestamp - GRACE;
        sequencer.setRound(0, sinceUp, sinceUp, 3);
        _preview(0, 0);
        vm.warp(market.closesAt());
        _preview(REF, 1);
        market.clear(1);
        (, uint64 price, uint256 volume) = market.lastResult();
        require(price == REF && volume == 1);
    }
}
