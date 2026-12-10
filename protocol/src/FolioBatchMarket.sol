// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

interface IAsset {
    function decimals() external view returns (uint8);
    function balanceOf(address user) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

/// @notice One market per deployment. Requires conventional fixed-balance ERC-20s.
contract FolioBatchMarket {
    uint256 public constant MAX_ORDERS = 32;
    uint256 private constant LOT = 1e18;
    IAsset public immutable base;
    IAsset public immutable quote;
    uint32 public immutable windowSeconds;
    uint256 public baseLiability;
    uint256 public quoteLiability;
    uint64 public epoch = 1;
    uint64 public closesAt;
    uint64 private nextId = 1;
    bool private entered;

    struct Balance {
        uint256 baseFree;
        uint256 quoteFree;
        uint256 baseLocked;
        uint256 quoteLocked;
    }

    struct Mandate {
        uint64 version;
        bool buy;
        uint64 expiry;
        uint128 maxOrderSpend;
        uint128 totalSpend;
        uint128 spent;
        uint128 reserved;
    }

    struct Order {
        uint64 id;
        address owner;
        address agent;
        bool buy;
        uint64 lots;
        uint64 limitPrice;
        uint64 version;
        bool open;
    }

    struct Result {
        uint64 epochId;
        uint64 price;
        uint256 matchedLots;
    }

    mapping(address => Balance) public balanceOf;
    mapping(address => mapping(address => Mandate)) public mandateOf;
    Order[] private book;
    Result public lastResult;

    error InvalidAssets();
    error InvalidAmount();
    error InvalidMandate();
    error StaleEpoch();
    error WindowClosed();
    error WindowOpen();
    error Unauthorized();
    error CapExceeded();
    error InsufficientBalance();
    error BookFull();
    error UnknownOrder();
    error TransferFailed();
    error CustodyShortfall();
    error Reentered();

    event Deposited(address indexed owner, bool isBase, uint256 amount);
    event Withdrawn(address indexed owner, bool isBase, uint256 amount);
    event MandateSet(
        address indexed owner,
        address indexed agent,
        uint64 version,
        bool buy,
        uint64 expiry,
        uint128 maxOrderSpend,
        uint128 totalSpend
    );
    event MandateRevoked(address indexed owner, address indexed agent, uint64 version);
    event OrderSubmitted(
        uint64 indexed epochId,
        uint64 indexed id,
        address indexed owner,
        address agent,
        bool buy,
        uint64 lots,
        uint64 limitPrice,
        uint64 version
    );
    event OrderVoided(uint64 indexed epochId, uint64 indexed id);
    event OrderFilled(
        uint64 indexed epochId, uint64 indexed id, address indexed owner, bool buy, uint64 lots, uint64 price
    );
    event BatchCleared(uint64 indexed epochId, uint64 price, uint256 matchedLots);

    constructor(address base_, address quote_, uint32 windowSeconds_) {
        if (
            base_ == quote_ || base_.code.length == 0 || quote_.code.length == 0 || IAsset(base_).decimals() != 18
                || IAsset(quote_).decimals() != 6
        ) revert InvalidAssets();
        if (windowSeconds_ == 0) revert InvalidAmount();
        base = IAsset(base_);
        quote = IAsset(quote_);
        windowSeconds = windowSeconds_;
        closesAt = uint64(block.timestamp) + windowSeconds_;
    }

    modifier locked() {
        if (entered) revert Reentered();
        entered = true;
        _;
        entered = false;
    }

    function deposit(bool isBase, uint256 amount) external locked {
        if (amount == 0) revert InvalidAmount();
        IAsset token = isBase ? base : quote;
        uint256 beforeBal = token.balanceOf(address(this));
        if (beforeBal < (isBase ? baseLiability : quoteLiability)) revert CustodyShortfall();
        if (
            !token.transferFrom(msg.sender, address(this), amount)
                || token.balanceOf(address(this)) - beforeBal != amount
        ) revert TransferFailed();
        if (isBase) {
            baseLiability += amount;
            balanceOf[msg.sender].baseFree += amount;
        } else {
            quoteLiability += amount;
            balanceOf[msg.sender].quoteFree += amount;
        }
        emit Deposited(msg.sender, isBase, amount);
    }

    function withdraw(bool isBase, uint256 amount) external locked {
        if (amount == 0) revert InvalidAmount();
        Balance storage b = balanceOf[msg.sender];
        if (amount > (isBase ? b.baseFree : b.quoteFree)) revert InsufficientBalance();
        IAsset token = isBase ? base : quote;
        uint256 beforeBal = token.balanceOf(msg.sender);
        uint256 beforeEscrow = token.balanceOf(address(this));
        if (beforeEscrow < (isBase ? baseLiability : quoteLiability)) revert CustodyShortfall();
        if (isBase) {
            baseLiability -= amount;
            b.baseFree -= amount;
        } else {
            quoteLiability -= amount;
            b.quoteFree -= amount;
        }
        if (
            !token.transfer(msg.sender, amount) || token.balanceOf(msg.sender) - beforeBal != amount
                || beforeEscrow - token.balanceOf(address(this)) != amount
        ) revert TransferFailed();
        emit Withdrawn(msg.sender, isBase, amount);
    }

    /// @dev BUY caps use quote micro-units. SELL caps use whole base lots.
    function setMandate(address agent, bool buy, uint64 expiry, uint128 maxOrderSpend, uint128 totalSpend) external {
        if (agent == address(0) || expiry <= block.timestamp || maxOrderSpend == 0 || maxOrderSpend > totalSpend) {
            revert InvalidMandate();
        }
        uint64 version = _resetMandate(agent);
        mandateOf[msg.sender][agent] = Mandate(version, buy, expiry, maxOrderSpend, totalSpend, 0, 0);
        emit MandateSet(msg.sender, agent, version, buy, expiry, maxOrderSpend, totalSpend);
    }

    function revokeMandate(address agent) external {
        uint64 version = _resetMandate(agent);
        mandateOf[msg.sender][agent].version = version;
        emit MandateRevoked(msg.sender, agent, version);
    }

    function _resetMandate(address agent) private returns (uint64 version) {
        version = mandateOf[msg.sender][agent].version + 1;
        for (uint256 i; i < book.length; ++i) {
            Order storage o = book[i];
            if (o.open && o.owner == msg.sender && o.agent == agent) _void(o);
        }
        delete mandateOf[msg.sender][agent];
    }

    function getOrder(uint256 slot) external view returns (Order memory) {
        return book[slot];
    }

    function orderCount() external view returns (uint256) {
        return book.length;
    }

    function submitOrder(
        uint64 expectedEpoch,
        uint64 expectedVersion,
        address owner,
        bool buy,
        uint64 lots,
        uint64 limitPrice
    ) external returns (uint64 id) {
        if (epoch != expectedEpoch) revert StaleEpoch();
        if (block.timestamp >= closesAt) {
            if (book.length != 0) revert WindowClosed();
            closesAt = uint64(block.timestamp) + windowSeconds;
        }
        if (lots == 0 || limitPrice == 0) revert InvalidAmount();
        if (!_fullyBacked()) revert CustodyShortfall();
        Mandate storage m = mandateOf[owner][msg.sender];
        if (
            m.version != expectedVersion || m.expiry <= block.timestamp || m.buy != buy
                || !_participantsAllowed(owner, msg.sender)
        ) {
            revert Unauthorized();
        }
        uint128 spend = _spend(buy, lots, limitPrice);
        if (spend > m.maxOrderSpend || uint256(m.spent) + m.reserved + spend > m.totalSpend) revert CapExceeded();
        Balance storage b = balanceOf[owner];
        if (buy) {
            if (b.quoteFree < spend) revert InsufficientBalance();
            b.quoteFree -= spend;
            b.quoteLocked += spend;
        } else {
            uint256 units = uint256(lots) * LOT;
            if (b.baseFree < units) revert InsufficientBalance();
            b.baseFree -= units;
            b.baseLocked += units;
        }
        m.reserved += spend;
        id = nextId++;
        Order memory order = Order(id, owner, msg.sender, buy, lots, limitPrice, m.version, true);
        _insert(order);
        emit OrderSubmitted(epoch, id, owner, msg.sender, buy, lots, limitPrice, m.version);
    }

    function _insert(Order memory order) private {
        for (uint256 i; i < book.length; ++i) {
            Order storage old = book[i];
            if (old.open && !_valid(old)) _void(old);
            if (!old.open) {
                book[i] = order;
                return;
            }
        }
        if (book.length == MAX_ORDERS) revert BookFull();
        book.push(order);
    }

    function _spend(bool buy, uint64 lots, uint64 price) private pure returns (uint128) {
        return buy ? uint128(lots) * price : uint128(lots);
    }

    function _participantsAllowed(address, address) internal view virtual returns (bool) {
        return true;
    }

    function _valid(Order memory o) private view returns (bool) {
        Mandate storage m = mandateOf[o.owner][o.agent];
        return o.open && m.version == o.version && m.expiry > block.timestamp && _participantsAllowed(o.owner, o.agent);
    }

    function cancelOrder(uint64 expectedEpoch, uint64 id) external {
        if (epoch != expectedEpoch) revert StaleEpoch();
        for (uint256 i; i < book.length; ++i) {
            Order storage o = book[i];
            if (!o.open || o.id != id) continue;
            // Anyone can release an expired order, including after the cutoff.
            if (_valid(o)) {
                if (block.timestamp >= closesAt) revert WindowClosed();
                if (msg.sender != o.owner && msg.sender != o.agent) revert Unauthorized();
            }
            _void(o);
            return;
        }
        revert UnknownOrder();
    }

    function _void(Order storage o) private {
        _settle(o, 0, 0);
        emit OrderVoided(epoch, o.id);
    }

    function _settle(Order storage o, uint64 fill, uint64 price) private {
        Balance storage b = balanceOf[o.owner];
        Mandate storage m = mandateOf[o.owner][o.agent];
        uint128 reservation = _spend(o.buy, o.lots, o.limitPrice);
        uint128 actual = _spend(o.buy, fill, price);
        m.reserved -= reservation;
        m.spent += actual;
        if (o.buy) {
            b.quoteLocked -= reservation;
            b.quoteFree += reservation - actual;
            b.baseFree += uint256(fill) * LOT;
        } else {
            b.baseLocked -= uint256(o.lots) * LOT;
            b.baseFree += uint256(o.lots - fill) * LOT;
            b.quoteFree += uint128(fill) * price;
        }
        o.open = false;
        if (fill != 0) emit OrderFilled(epoch, o.id, o.owner, o.buy, fill, price);
    }

    function preview() external view returns (uint64 price, uint256 matchedLots) {
        (price, matchedLots,) = _plan();
    }

    function clear(uint64 expectedEpoch) external {
        if (epoch != expectedEpoch) revert StaleEpoch();
        if (block.timestamp < closesAt) revert WindowOpen();
        (uint64 price, uint256 matchedLots, uint64[] memory fills) = _plan();
        for (uint256 i; i < book.length; ++i) {
            if (book[i].open) _settle(book[i], fills[i], price);
        }
        lastResult = Result(epoch, price, matchedLots);
        emit BatchCleared(epoch, price, matchedLots);
        delete book;
        ++epoch;
        nextId = 1;
        closesAt = uint64(block.timestamp) + windowSeconds;
    }

    // Both lists contain only valid orders. Price priority, then smaller submission ID.
    function _sortSide(Order[] memory orders, bool buy, uint64 bandLimit)
        private
        view
        returns (uint256[] memory indexes, uint256 count)
    {
        indexes = new uint256[](orders.length);
        for (uint256 i; i < orders.length; ++i) {
            Order memory current = orders[i];
            if (
                current.buy != buy || (buy ? current.limitPrice < bandLimit : current.limitPrice > bandLimit)
                    || !_valid(current)
            ) continue;
            uint256 j = count++;
            while (j > 0) {
                Order memory other = orders[indexes[j - 1]];
                bool prior = buy ? other.limitPrice > current.limitPrice : other.limitPrice < current.limitPrice;
                if (prior || (other.limitPrice == current.limitPrice && other.id < current.id)) break;
                indexes[j] = indexes[j - 1];
                --j;
            }
            indexes[j] = i;
        }
    }

    function _priceBand() internal view virtual returns (uint64 floor, uint64 ceiling) {
        return (1, type(uint64).max);
    }

    function _fullyBacked() private view returns (bool) {
        return base.balanceOf(address(this)) >= baseLiability && quote.balanceOf(address(this)) >= quoteLiability;
    }

    function _plan() private view returns (uint64 price, uint256 volume, uint64[] memory fills) {
        Order[] memory orders = book;
        fills = new uint64[](orders.length);
        if (orders.length < 2 || !_fullyBacked()) return (0, 0, fills);
        (uint64 floor, uint64 ceiling) = _priceBand();
        if (floor > ceiling) return (0, 0, fills);
        (uint256[] memory bids, uint256 bidCount) = _sortSide(orders, true, floor);
        (uint256[] memory asks, uint256 askCount) = _sortSide(orders, false, ceiling);
        (price, volume) = _match(orders, bids, bidCount, asks, askCount, fills);
        if (volume > 0) {
            if (price < floor) price = floor;
            _prorateMargin(orders, bids, bidCount, fills);
            _prorateMargin(orders, asks, askCount, fills);
        }
    }

    function _match(
        Order[] memory orders,
        uint256[] memory bids,
        uint256 bidCount,
        uint256[] memory asks,
        uint256 askCount,
        uint64[] memory fills
    ) private pure returns (uint64 price, uint256 volume) {
        uint256 b;
        uint256 a;
        while (b < bidCount && a < askCount) {
            uint256 bid = bids[b];
            uint256 ask = asks[a];
            if (orders[bid].limitPrice < orders[ask].limitPrice) break;
            uint64 wanted = orders[bid].lots - fills[bid];
            uint64 offered = orders[ask].lots - fills[ask];
            uint64 trade = wanted < offered ? wanted : offered;
            fills[bid] += trade;
            fills[ask] += trade;
            volume += trade;
            price = orders[ask].limitPrice;
            if (wanted == trade) ++b;
            if (offered == trade) ++a;
        }
    }

    // Only the last filled price tier on either side can be partially allocated.
    function _prorateMargin(Order[] memory orders, uint256[] memory indexes, uint256 count, uint64[] memory fills)
        private
        pure
    {
        uint256 end = count;
        while (end > 0 && fills[indexes[end - 1]] == 0) --end;
        if (end == 0) return;
        uint64 limit = orders[indexes[end - 1]].limitPrice;
        uint256 start = end - 1;
        while (start > 0 && orders[indexes[start - 1]].limitPrice == limit) --start;
        while (end < count && orders[indexes[end]].limitPrice == limit) ++end;
        if (end - start == 1) return;

        uint256 offered;
        uint256 filled;
        for (uint256 i = start; i < end; ++i) {
            offered += orders[indexes[i]].lots;
            filled += fills[indexes[i]];
        }
        if (filled == offered) return;
        uint256[] memory remainders = new uint256[](end - start);
        uint256 dust = filled;
        for (uint256 i = start; i < end; ++i) {
            uint256 slot = indexes[i];
            uint256 weighted = filled * orders[slot].lots;
            uint64 share = uint64(weighted / offered);
            fills[slot] = share;
            dust -= share;
            remainders[i - start] = weighted % offered;
        }
        // There are fewer residual lots than orders. Equal remainders follow ascending ID.
        while (dust > 0) {
            uint256 best;
            for (uint256 i = 1; i < remainders.length; ++i) {
                if (remainders[i] > remainders[best]) best = i;
            }
            ++fills[indexes[start + best]];
            remainders[best] = 0;
            --dust;
        }
    }
}
