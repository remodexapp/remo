// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {GuardedFolioBatchMarket} from "./GuardedFolioBatchMarket.sol";
import {IAsset} from "./FolioBatchMarket.sol";
import {IStockControls, IStockRegistry, ICashControls} from "./RobinhoodStockMarket.sol";

interface IRiskToken is IAsset {
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IPrivateRiskVenue {
    function riskSettlementVersion() external pure returns (bytes32);
    function registerRiskAccount() external;
}

/// @notice Owner-funded segregated custody and risk policy for one independently verified market.
contract FolioRiskAccount {
    struct Policy {
        address session;
        uint128 perOrderLimit;
        uint128 dailyLimit;
        uint128 lifetimeLimit;
        uint16 maxDrawdownBps;
        uint64 expiry;
    }

    address public immutable owner;
    GuardedFolioBatchMarket public immutable market;
    bytes32 public immutable marketCodehash;
    bool public immutable settlementProtected;
    IRiskToken public immutable base;
    IRiskToken public immutable quote;
    uint256 public constant DELAY = 1 days;

    Policy public policy;
    Policy public pendingPolicy;
    uint64 public activateAfter;
    uint64 public policyVersion = 1;
    uint64 public usageDay;
    uint128 public dailyUsed;
    uint128 public lifetimeUsed;
    uint128 public highWatermark;
    bool private entered;

    error Unauthorized();
    error InvalidMarket();
    error InvalidPolicy();
    error WrongRoute();
    error StalePolicy();
    error Pending();
    error InvalidOrder();
    error OverBudget();
    error Drawdown();
    error OracleUnavailable();
    error TransferFailed();
    error OutstandingOrder();

    event PolicyApplied(uint64 indexed version, address indexed session);
    event PolicyScheduled(uint64 activatesAt, address indexed session);
    event BudgetCharged(uint64 indexed version, uint64 indexed day, uint128 amount, bool buy);
    event EquityObserved(uint128 equity, uint128 highWatermark);
    event CapitalMoved(bool deposit, bool indexed isBase, uint256 amount);

    constructor(address owner_, address market_, bytes32 expectedMarketCodehash, Policy memory initial) {
        if (owner_ == address(0) || owner_ == address(this)) revert InvalidPolicy();
        if (market_.code.length == 0 || market_.codehash != expectedMarketCodehash) revert InvalidMarket();
        owner = owner_;
        market = GuardedFolioBatchMarket(market_);
        marketCodehash = expectedMarketCodehash;
        base = IRiskToken(address(market.base()));
        quote = IRiskToken(address(market.quote()));
        if (address(base) == address(quote) || base.decimals() != 18 || quote.decimals() != 6) revert InvalidMarket();
        _validate(initial);
        policy = initial;

        // Only an owner-pinned runtime is trusted. The marker selects its custody/execution ABI.
        (bool ok, bytes memory result) = market_.staticcall(abi.encodeCall(IPrivateRiskVenue.riskSettlementVersion, ()));
        settlementProtected =
            ok && result.length == 32 && abi.decode(result, (bytes32)) == keccak256("FolioPrivateRisk/1");
        if (settlementProtected) IPrivateRiskVenue(market_).registerRiskAccount();
        emit PolicyApplied(policyVersion, initial.session);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier locked() {
        if (entered) revert Unauthorized();
        entered = true;
        _;
        entered = false;
    }

    function _validate(Policy memory next) private view {
        if (
            next.session == address(0) || next.session == owner || next.session == address(this)
                || next.session == address(market) || next.expiry <= block.timestamp || next.maxDrawdownBps > 10_000
                || next.perOrderLimit > next.dailyLimit || next.dailyLimit > next.lifetimeLimit
        ) revert InvalidPolicy();
    }

    function configure(Policy calldata next) external onlyOwner locked {
        _validate(next);
        Policy memory current = policy;
        if (
            next.session == current.session && next.perOrderLimit <= current.perOrderLimit
                && next.dailyLimit <= current.dailyLimit && next.lifetimeLimit <= current.lifetimeLimit
                && next.maxDrawdownBps <= current.maxDrawdownBps && next.expiry <= current.expiry
        ) {
            _apply(next);
        } else {
            pendingPolicy = next;
            activateAfter = uint64(block.timestamp + DELAY);
            emit PolicyScheduled(activateAfter, next.session);
        }
    }

    function activate() external onlyOwner locked {
        if (activateAfter == 0 || block.timestamp < activateAfter) revert Pending();
        Policy memory next = pendingPolicy;
        _validate(next);
        _apply(next);
    }

    function revoke() external onlyOwner locked {
        Policy memory disabled;
        _apply(disabled);
    }

    function _apply(Policy memory next) private {
        _cancelPublic();
        delete pendingPolicy;
        delete activateAfter;
        policy = next;
        emit PolicyApplied(++policyVersion, next.session);
    }

    /// @notice Cancel the public mandate or invalidate all outstanding private signatures for this version.
    function cancelOrder() external locked {
        if (msg.sender != owner && msg.sender != policy.session) revert Unauthorized();
        _cancelPublic();
        emit PolicyApplied(++policyVersion, policy.session);
    }

    function _cancelPublic() private {
        // The legacy venue's revoke also voids open orders after cutoff and before clear.
        if (!settlementProtected) market.revokeMandate(address(this));
    }

    function _price() private view returns (uint64) {
        uint256 price = market.referencePrice();
        if (price == 0 || price > type(uint64).max) revert OracleUnavailable();
        return uint64(price);
    }

    function _equity(uint64 mark) private view returns (uint128) {
        (uint256 baseFree, uint256 quoteFree, uint256 baseLocked, uint256 quoteLocked) = market.balanceOf(address(this));
        uint256 stock = baseFree + baseLocked;
        uint256 nav = quoteFree + quoteLocked + (stock / 1e18) * mark + (stock % 1e18) * mark / 1e18;
        return _amount128(nav);
    }

    function _amount128(uint256 n) private pure returns (uint128) {
        if (n > type(uint128).max) revert OverBudget();
        return uint128(n);
    }

    function _observe(uint128 equity) private {
        if (equity > highWatermark) highWatermark = equity;
        emit EquityObserved(equity, highWatermark);
    }

    function _breached(uint128 equity) private view returns (bool) {
        uint128 peak = highWatermark;
        return peak > equity && uint256(peak - equity) * 10_000 >= uint256(peak) * policy.maxDrawdownBps;
    }

    /// @notice Anyone may record an observed peak or void an outstanding legacy buy on a breached mark.
    function checkpoint() external locked returns (uint128 equity, bool breached) {
        equity = _equity(_price());
        _observe(equity);
        breached = _breached(equity);
        if (breached && !settlementProtected) {
            (, bool buy,,,,, uint128 reserved) = market.mandateOf(address(this), address(this));
            if (buy && reserved > 0) _cancelPublic();
        }
    }

    function _scalePeak(uint128 beforeNav, uint128 afterNav) private {
        uint256 peak = highWatermark;
        if (beforeNav > peak) peak = beforeNav;
        // Rounded up to avoid eroding a drawdown through repeated tiny capital flows.
        if (beforeNav == 0) {
            if (peak != 0 && afterNav != 0) revert OracleUnavailable();
            highWatermark = afterNav;
        } else {
            uint256 product = peak * afterNav;
            highWatermark = _amount128(product == 0 ? 0 : (product - 1) / beforeNav + 1);
        }
        emit EquityObserved(afterNav, highWatermark);
    }

    function deposit(bool isBase, uint256 amount) external onlyOwner locked {
        if (address(market).codehash != marketCodehash) revert InvalidMarket();
        uint64 mark = _price();
        uint128 beforeNav = _equity(mark);
        IRiskToken token = isBase ? base : quote;
        if (!token.transferFrom(owner, address(this), amount) || !token.approve(address(market), amount)) {
            revert TransferFailed();
        }
        market.deposit(isBase, amount);
        if (!token.approve(address(market), 0)) revert TransferFailed();
        _scalePeak(beforeNav, _equity(mark));
        emit CapitalMoved(true, isBase, amount);
    }

    /// @dev External view isolates oracle/arithmetic failures so they cannot disable owner withdrawals.
    function valuation() external view returns (uint64 mark, uint128 equity) {
        mark = _price();
        equity = _equity(mark);
    }

    function withdraw(bool isBase, uint256 amount) external onlyOwner locked {
        // Any new trade after the withdrawal must be explicitly authorized against the new version.
        _cancelPublic();
        emit PolicyApplied(++policyVersion, policy.session);
        uint64 mark;
        uint128 beforeNav;
        try this.valuation{gas: 500_000}() returns (uint64 p, uint128 equity) {
            mark = p;
            beforeNav = equity;
        } catch {}
        market.withdraw(isBase, amount);
        if (!(isBase ? base : quote).transfer(owner, amount)) revert TransferFailed();
        (uint256 b, uint256 q, uint256 bl, uint256 ql) = market.balanceOf(address(this));
        if ((b | q | bl | ql) == 0) {
            highWatermark = 0;
        } else if (mark != 0 && beforeNav != 0) {
            uint128 afterNav = _equity(mark);
            // A sub-micro residual holding cannot justify a fresh peak on subsequent deposits.
            if (afterNav != 0) _scalePeak(beforeNav, afterNav);
        }
        emit CapitalMoved(false, isBase, amount);
    }

    /// @notice Return accidentally transferred base/quote outside market escrow to the immutable owner.
    function recoverLoose(bool isBase) external onlyOwner locked {
        IRiskToken token = isBase ? base : quote;
        if (!token.transfer(owner, token.balanceOf(address(this)))) revert TransferFailed();
    }

    function _checkSession(address agent, uint64 version) private view {
        if (version != policyVersion) revert StalePolicy();
        if (agent == address(0) || agent != policy.session || block.timestamp >= policy.expiry) revert Unauthorized();
        if (address(market).codehash != marketCodehash) revert InvalidMarket();
    }

    function _checkBudget(uint128 orderValue, uint128 charge) private view {
        uint256 used = usageDay == block.timestamp / 1 days ? dailyUsed : 0;
        if (
            orderValue > policy.perOrderLimit || used + charge > policy.dailyLimit
                || uint256(lifetimeUsed) + charge > policy.lifetimeLimit
        ) revert OverBudget();
    }

    function _orderRisk(bool buy, uint64 lots, uint64 filled, uint64 limit, uint64 execution)
        private
        view
        returns (uint128 equity, uint128 charge)
    {
        if (lots == 0 || filled > lots || limit == 0) revert InvalidOrder();
        uint64 mark = _price();
        equity = _equity(mark);
        if (buy && _breached(equity)) revert Drawdown();
        uint64 unit = mark > limit ? mark : limit;
        if (execution > unit) unit = execution;
        charge = uint128(filled) * unit;
        _checkBudget(uint128(lots) * unit, charge);
    }

    function _charge(uint128 equity, uint128 charge, bool buy) private {
        _observe(equity);
        uint64 today = uint64(block.timestamp / 1 days);
        if (today != usageDay) {
            usageDay = today;
            dailyUsed = 0;
        }
        dailyUsed += charge;
        lifetimeUsed += charge;
        emit BudgetCharged(policyVersion, today, charge, buy);
    }

    function _checkLegacyParticipants() private view {
        // The legacy market sees this account as both trade owner and agent.
        IStockRegistry registry = IStockRegistry(IStockControls(address(base)).ACCESS_CONTROLLED_REGISTRY());
        ICashControls cash = ICashControls(address(quote));
        if (
            registry.isBlocked(owner) || registry.isBlocked(msg.sender) || cash.isFrozen(owner)
                || cash.isFrozen(msg.sender)
        ) {
            revert Unauthorized();
        }
    }

    /// @notice Legacy guarded market route. One non-refundable gross submission charge per accepted order.
    function submitOrder(uint64 expectedPolicyVersion, uint64 expectedEpoch, bool buy, uint64 lots, uint64 limitPrice)
        external
        locked
        returns (uint64 id)
    {
        if (settlementProtected) revert WrongRoute();
        _checkSession(msg.sender, expectedPolicyVersion);
        _checkLegacyParticipants();
        (,,,,,, uint128 reserved) = market.mandateOf(address(this), address(this));
        if (reserved != 0) revert OutstandingOrder();
        (uint128 equity, uint128 charge) = _orderRisk(buy, lots, lots, limitPrice, 0);
        _charge(equity, charge, buy);
        uint64 midnight = uint64((block.timestamp / 1 days + 1) * 1 days);
        uint64 expiry = policy.expiry < midnight ? policy.expiry : midnight;
        uint128 spend = buy ? uint128(lots) * limitPrice : lots;
        market.setMandate(address(this), buy, expiry, spend, spend);
        (uint64 version,,,,,,) = market.mandateOf(address(this), address(this));
        return market.submitOrder(expectedEpoch, version, address(this), buy, lots, limitPrice);
    }

    function checkPrivateOrder(address agent, bool buy, uint64 lots, uint64 limitPrice, uint64 expectedPolicyVersion)
        external
        view
    {
        if (!settlementProtected) revert WrongRoute();
        _checkSession(agent, expectedPolicyVersion);
        _orderRisk(buy, lots, lots, limitPrice, 0);
    }

    /// @notice The pinned private venue authenticates the order and calls once per fill before changing custody.
    function authorizePrivateOrder(
        address agent,
        bool buy,
        uint64 lots,
        uint64 filled,
        uint64 limitPrice,
        uint64 executionPrice,
        uint64 expectedPolicyVersion
    ) external locked {
        if (!settlementProtected || msg.sender != address(market)) revert Unauthorized();
        _checkSession(agent, expectedPolicyVersion);
        if (filled != 0 && (executionPrice == 0 || (buy ? executionPrice > limitPrice : executionPrice < limitPrice))) {
            revert InvalidOrder();
        }
        (uint128 equity, uint128 charge) = _orderRisk(buy, lots, filled, limitPrice, executionPrice);
        _charge(equity, charge, buy);
    }
}
