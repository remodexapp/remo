// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {FolioOrderAgent} from "../src/FolioOrderAgent.sol";
import {GuardedFolioBatchMarket} from "../src/GuardedFolioBatchMarket.sol";
import {DevToken} from "../src/DevToken.sol";
import {GuardVm, StockFixture, FeedFixture} from "./GuardedFolioBatchMarket.t.sol";

contract FolioOrderAgentTest {
    GuardVm private constant vm = GuardVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    GuardedFolioBatchMarket private market;
    FolioOrderAgent private agent;
    FeedFixture private feed;
    uint64 private constant P = 100e6;
    uint64 private expiry;

    function setUp() public {
        vm.warp(3 days);
        StockFixture stock = new StockFixture();
        DevToken cash = new DevToken("Cash","CASH",6);
        feed = new FeedFixture(8, 100e8, block.timestamp);
        FeedFixture cashFeed = new FeedFixture(6, 1e6, block.timestamp);
        market = new GuardedFolioBatchMarket(address(stock),address(cash),180,
            GuardedFolioBatchMarket.GuardConfig(address(feed),address(cashFeed),3600,86400,100,address(0),0));
        agent = new FolioOrderAgent(market);
        expiry = uint64(block.timestamp + 1 days);
        cash.faucet(3 * P);
        cash.approve(address(market),3 * P);
        market.deposit(false,3 * P);
        market.setMandate(address(agent),true,expiry,P,3 * P);
        stock.faucet(1 ether);
        stock.approve(address(market),1 ether);
        market.deposit(true,1 ether);
        market.setMandate(address(this),false,expiry,1,1);
    }

    function rejected(bytes memory data) private {
        (bool ok,) = address(agent).call(data);
        require(!ok,"request must be rejected");
    }

    function testOneInstructionOneSubmissionAndOneFill() public {
        uint256 id = agent.queue(0,1,true,1,P);
        rejected(abi.encodeCall(agent.queue,(0,1,true,1,P)));
        rejected(abi.encodeCall(agent.queue,(id,1,true,1,P)));
        vm.prank(address(7));
        (uint64 epoch,uint64 orderId) = agent.execute(id);
        require(epoch==1 && orderId==1);
        rejected(abi.encodeCall(agent.execute,(id)));
        rejected(abi.encodeCall(agent.queue,(0,1,true,1,P)));
        market.submitOrder(epoch,1,address(this),false,1,P);
        vm.warp(market.closesAt());
        market.clear(epoch);
        (,,uint256 filled)=market.lastResult();
        require(filled==1 && agent.latestInstruction(address(this))==id);
    }

    function testNoCounterpartyReleasesWholeReservation() public {
        uint256 id = agent.queue(0,1,true,1,P);
        agent.execute(id);
        vm.warp(market.closesAt());
        market.clear(1);
        (,uint256 free,,uint256 locked)=market.balanceOf(address(this));
        (,,uint256 filled)=market.lastResult();
        require(filled==0 && free==3*P && locked==0);
        rejected(abi.encodeCall(agent.execute,(id)));
    }

    function testRevocationExpiryCancelAndReplacement() public {
        uint256 id=agent.queue(0,1,true,1,P);
        vm.prank(address(8));
        (bool ok,)=address(agent).call(abi.encodeCall(agent.cancel,(id)));
        require(!ok);
        market.revokeMandate(address(agent));
        rejected(abi.encodeCall(agent.execute,(id)));
        market.setMandate(address(agent),true,expiry,P,3*P);
        rejected(abi.encodeCall(agent.execute,(id)));
        uint256 fresh=agent.queue(id,3,true,1,P);
        agent.cancel(fresh);
        rejected(abi.encodeCall(agent.execute,(fresh)));
        fresh=agent.queue(fresh,3,true,1,P);
        vm.warp(expiry);
        rejected(abi.encodeCall(agent.execute,(fresh)));
        require(market.orderCount()==0);
    }

    function testPriceAndBudgetChecksDoNotConsumeInstruction() public {
        rejected(abi.encodeCall(agent.queue,(0,1,false,1,P)));
        rejected(abi.encodeCall(agent.queue,(0,1,true,2,P)));
        uint256 id=agent.queue(0,1,true,1,P/2);
        rejected(abi.encodeCall(agent.execute,(id)));
        feed.setRound(50e8,block.timestamp,block.timestamp,3);
        agent.execute(id);
        require(market.orderCount()==1);
    }
}
