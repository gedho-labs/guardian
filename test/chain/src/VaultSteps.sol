// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import {VaultStandIn} from "./VaultStandIn.sol";

interface IToken {
    function balanceOf(address account) external view returns (uint256);
    function take(address account, uint256 amount) external;
}

/// @notice Stands in for a GedhoVault on a fork, for the calls after the protections and for the
/// wind-down. Like VaultStandIn it checks what the vault checks for each call and reverts with the same
/// errors, but it trades and sends nothing: a sale takes the asset from a token that the test sets, a
/// withdrawal is paid to the vault at once as USDG that waits to be shared, and every call is counted.
/// A sale reads the price of the feed and is refused with `PriceStale` when the feed gives none. The
/// test sets the state of the vault. A sale is refused above `saleLimit` with the message of the
/// router, as the router refuses a trade that is too large for the pool to pay the least that the
/// vault asks.
contract VaultSteps is VaultStandIn {
    error WindDownNotAllowed();
    error AssetShared();
    error PriceStale(uint256 updatedAt);

    uint8 internal constant NORMAL = 0;
    uint8 internal constant EMERGENCY = 2;
    uint8 internal constant WIND_DOWN = 4;
    uint256 internal constant REOPEN_WINDOW = 30 minutes;
    uint256 internal constant WIND_DOWN_AFTER = 14 days;
    uint256 internal constant WIND_DOWN_ASSET_AFTER = 30 days;

    IToken public immutable ASSET;
    uint48 public lighterAccount = 1;
    bool public lighterStopped;
    uint256 public shortSize;
    uint64 public positionHeldSince;
    uint64 public windDownAt;
    uint256 public saleLimit = type(uint256).max;
    /// @dev What reached the vault and is not shared yet, and what was shared.
    uint256 public arrived;
    uint256 public shared;

    uint256 public alignCalls;
    uint256 public repeatCalls;
    uint256 public soldAfterTrigger;
    uint256 public windDownCalls;
    uint256 public closeCalls;
    uint256 public soldInWindDown;
    uint256 public withdrawn;
    uint256 public withdrawCalls;
    uint256 public distributeCalls;
    mapping(uint48 => uint256) public closedAccount;

    constructor(address feed, address asset) VaultStandIn(feed) {
        ASSET = IToken(asset);
    }

    function setSteps(
        uint256 shortSize_,
        uint64 positionHeldSince_,
        bool lighterStopped_,
        uint256 saleLimit_
    ) external {
        shortSize = shortSize_;
        positionHeldSince = positionHeldSince_;
        lighterStopped = lighterStopped_;
        saleLimit = saleLimit_;
        windDownAt = status == WIND_DOWN ? uint64(block.timestamp) : 0;
        arrived = 0;
        shared = 0;
        alignCalls = 0;
        repeatCalls = 0;
        soldAfterTrigger = 0;
        windDownCalls = 0;
        closeCalls = 0;
        soldInWindDown = 0;
        withdrawn = 0;
        withdrawCalls = 0;
        distributeCalls = 0;
    }

    function baseStatus() external view returns (uint8) {
        return status;
    }

    // ---------------------------------------------------------------- after the protections

    function publicAlign() external returns (uint256) {
        if (status != NORMAL) revert StatusForbids(status);
        if (lighterStopped) revert LighterStopped();
        if (positionHeldSince == 0 || block.timestamp < positionHeldSince + REOPEN_WINDOW) {
            revert NothingToDo();
        }
        if (shortSize <= ASSET.balanceOf(address(this))) revert NothingToDo();
        ++alignCalls;
        return 1;
    }

    function repeatClose() external {
        if (status != EMERGENCY) revert StatusForbids(status);
        if (lighterStopped) revert LighterStopped();
        if (shortSize == 0) revert NothingToDo();
        ++repeatCalls;
    }

    function sellAfterTrigger(uint256 maxAsset, uint256) external returns (uint256) {
        uint256 amount = _sellable(maxAsset);
        if (amount == 0) revert NothingToDo();
        _requirePrice();
        if (amount > saleLimit) revert("Too little received");
        ASSET.take(address(this), amount);
        soldAfterTrigger += amount;
        return amount;
    }

    /// @dev The asset has no short after a protection, in an emergency, or when it stayed unrepaired.
    function _sellable(uint256 maxAsset) internal view returns (uint256) {
        uint256 held = ASSET.balanceOf(address(this));
        bool triggered = status == EMERGENCY || holds & (GUARD | EMERGENCY_EXIT) != 0;
        if (!triggered) return 0;
        return held < maxAsset ? held : maxAsset;
    }

    // ---------------------------------------------------------------- wind-down

    function startWindDown() external {
        if (status == WIND_DOWN) revert StatusForbids(status);
        bool silent = block.timestamp > uint256(reportedHour) + WIND_DOWN_AFTER;
        if (!(lighterStopped || silent)) revert WindDownNotAllowed();
        status = WIND_DOWN;
        windDownAt = uint64(block.timestamp);
        ++windDownCalls;
    }

    function windDownClose(uint48 accountIndex) external {
        _requireWindDown();
        if (lighterStopped) revert LighterStopped();
        ++closedAccount[accountIndex];
        ++closeCalls;
    }

    function windDownSell(uint256 maxAsset, uint256) external returns (uint256) {
        _requireWindDown();
        if (block.timestamp >= windDownAt + WIND_DOWN_ASSET_AFTER) revert AssetShared();
        uint256 held = ASSET.balanceOf(address(this));
        uint256 amount = held < maxAsset ? held : maxAsset;
        if (amount == 0) revert NothingToDo();
        _requirePrice();
        if (amount > saleLimit) revert("Too little received");
        ASSET.take(address(this), amount);
        soldInWindDown += amount;
        return amount;
    }

    function windDownWithdraw(uint48, uint256 amount) external {
        _requireWindDown();
        if (amount == 0) revert NothingToDo();
        arrived += amount;
        withdrawn += amount;
        ++withdrawCalls;
    }

    function windDownDistribute() external returns (uint256 usdg, uint256 asset) {
        _requireWindDown();
        usdg = arrived;
        arrived = 0;
        shared += usdg;
        if (usdg != 0) ++distributeCalls;
        return (usdg, asset);
    }

    /// @dev A sale needs a price from Chainlink, as in the vault: a feed that fails gives none.
    function _requirePrice() internal view {
        try FEED.latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
            if (answer <= 0) revert PriceStale(updatedAt);
        } catch {
            revert PriceStale(0);
        }
    }

    function _requireWindDown() internal view {
        if (status != WIND_DOWN) revert StatusForbids(status);
    }
}
