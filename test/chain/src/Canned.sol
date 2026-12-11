// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

/// @notice Answers every view with canned bytes, per function selector. It takes the place of
/// GedhoMarkets and GedhoMarket on a fork, where the contracts of Gedho are not installed.
contract Canned {
    mapping(bytes4 => bytes) private _canned;

    function can(bytes4 selector, bytes calldata answer) external {
        _canned[selector] = answer;
    }

    fallback() external {
        bytes memory answer = _canned[msg.sig];
        require(answer.length > 0, "not canned");
        assembly {
            return(add(answer, 32), mload(answer))
        }
    }
}
