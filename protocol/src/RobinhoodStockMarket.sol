// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {GuardedFolioBatchMarket} from "./GuardedFolioBatchMarket.sol";

interface IStockControls {
    function ACCESS_CONTROLLED_REGISTRY() external view returns (address);
    function paused() external view returns (bool);
}

interface IStockRegistry {
    function isBlocked(address account) external view returns (bool);
}

interface ICashControls {
    function isFrozen(address account) external view returns (bool);
    function paused() external view returns (bool);
}

contract RobinhoodStockMarket is GuardedFolioBatchMarket {
    error InsufficientPolicyGas();

    constructor(address stock, address cash, uint32 window, GuardConfig memory config)
        GuardedFolioBatchMarket(stock, cash, window, config)
    {}

    function _participantsAllowed(address owner, address agent) internal view override returns (bool) {
        address stock = address(base);
        address cash = address(quote);
        if (
            !_returnsZero(stock, abi.encodeCall(IStockControls.paused, ()))
                || !_returnsZero(cash, abi.encodeCall(ICashControls.paused, ()))
        ) return false;

        (bool ok, uint256 result) = _readWord(stock, abi.encodeCall(IStockControls.ACCESS_CONTROLLED_REGISTRY, ()));
        if (!ok || result == 0 || result > type(uint160).max) return false;
        address registry = address(uint160(result));
        return _allowed(registry, cash, address(this)) && _allowed(registry, cash, owner)
            && (agent == owner || _allowed(registry, cash, agent));
    }

    function _allowed(address registry, address cash, address account) private view returns (bool) {
        return _returnsZero(registry, abi.encodeCall(IStockRegistry.isBlocked, (account)))
            && _returnsZero(cash, abi.encodeCall(ICashControls.isFrozen, (account)));
    }

    function _returnsZero(address target, bytes memory request) private view returns (bool) {
        (bool ok, uint256 word) = _readWord(target, request);
        return ok && word == 0;
    }

    function _readWord(address target, bytes memory request) private view returns (bool ok, uint256 word) {
        if (gasleft() < 98_000) revert InsufficientPolicyGas();
        assembly ("memory-safe") {
            ok := staticcall(90000, target, add(request, 32), mload(request), 0, 32)
            ok := and(ok, eq(returndatasize(), 32))
            word := mload(0)
        }
    }
}
