// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

/// @notice The asset of a market on a fork: balances that the test sets, and that a sale takes from.
contract TokenStandIn {
    mapping(address => uint256) public balanceOf;

    function set(address account, uint256 amount) external {
        balanceOf[account] = amount;
    }

    function take(address account, uint256 amount) external {
        balanceOf[account] -= amount;
    }
}
