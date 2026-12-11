// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

interface IFeed {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
    function getRoundData(uint80 roundId)
        external
        view
        returns (uint80, int256, uint256, uint256, uint80);
}

/// @notice Stands in for a GedhoVault on a fork, for the two calls that the guardian makes. It checks
/// what the vault checks for them (the state, the rise of the price over the price at 2x, two hours
/// without reports, and the round of 30 minutes ago) against the real Chainlink feed of the fork, and
/// reverts with the same errors. It only records the call: it trades and sends no order. The test sets
/// the price at 2x and the hour of the last report.
contract VaultStandIn {
    error StatusForbids(uint8 status);
    error LighterStopped();
    error AlreadyTriggered();
    error NothingToDo();
    error PriceBelowTrigger(uint256 price, uint256 trigger);
    error OperatorNotSilent(uint64 lastHour);
    error RiseNotSustained(uint80 roundId);

    uint256 internal constant GUARD = 1 << 4;
    uint256 internal constant EMERGENCY_EXIT = 1 << 5;
    uint256 internal constant GUARD_RISE_BPS = 3600;
    uint256 internal constant ADJUST_RISE_BPS = 2400;
    uint256 internal constant EMERGENCY_RISE_BPS = 4800;
    uint256 internal constant SILENT_AFTER = 2 hours;
    uint256 internal constant SUSTAINED = 30 minutes;

    IFeed public immutable FEED;
    /// @notice Price of the asset at which the books are at 2x, 8 decimals.
    uint256 public anchor;
    uint64 public reportedHour;
    uint8 public status;
    uint256 public holds;
    uint256 public guardCalls;
    uint256 public exitCalls;
    uint80 public lastRound;

    constructor(address feed) {
        FEED = IFeed(feed);
    }

    function set(uint256 anchor_, uint64 reportedHour_, uint8 status_) external {
        anchor = anchor_;
        reportedHour = reportedHour_;
        status = status_;
        holds = 0;
        guardCalls = 0;
        exitCalls = 0;
        lastRound = 0;
    }

    function guard(uint80 earlierRoundId) external {
        _requireTriggerable(GUARD | EMERGENCY_EXIT);
        (uint256 price, uint256 trigger) = _prices(GUARD_RISE_BPS);
        if (price < trigger) revert PriceBelowTrigger(price, trigger);
        if (!_silent()) _requireSustainedRise(earlierRoundId);
        holds |= GUARD;
        ++guardCalls;
        lastRound = earlierRoundId;
    }

    function emergencyExit() external {
        _requireTriggerable(EMERGENCY_EXIT);
        if (!_silent()) revert OperatorNotSilent(reportedHour);
        (uint256 price, uint256 trigger) = _prices(EMERGENCY_RISE_BPS);
        if (price < trigger) revert PriceBelowTrigger(price, trigger);
        holds = (holds & ~GUARD) | EMERGENCY_EXIT;
        ++exitCalls;
    }

    function _requireTriggerable(uint256 used) internal view {
        if (status != 0) revert StatusForbids(status);
        if (holds & used != 0) revert AlreadyTriggered();
        if (anchor == 0) revert NothingToDo();
    }

    function _silent() internal view returns (bool) {
        return block.timestamp > uint256(reportedHour) + SILENT_AFTER;
    }

    function _prices(uint256 riseBps) internal view returns (uint256 price, uint256 trigger) {
        (, int256 answer,,,) = FEED.latestRoundData();
        price = uint256(answer);
        trigger = (anchor * (10_000 + riseBps) + 9_999) / 10_000;
    }

    /// @dev The round was the price at the moment 30 minutes ago, and the rise by which an adjustment
    /// is due already (the same check as ChainlinkRounds.inForce).
    function _requireSustainedRise(uint80 roundId) internal view {
        uint256 moment = block.timestamp - SUSTAINED;
        if (!_inForce(roundId, moment)) revert RiseNotSustained(roundId);
        (, int256 answer,,,) = FEED.getRoundData(roundId);
        if (uint256(answer) < (anchor * (10_000 + ADJUST_RISE_BPS) + 9_999) / 10_000) {
            revert RiseNotSustained(roundId);
        }
    }

    function _inForce(uint80 roundId, uint256 moment) internal view returns (bool) {
        (int256 answer, uint256 updatedAt) = _round(roundId);
        if (answer <= 0 || updatedAt == 0 || updatedAt > moment) return false;
        (uint80 latest,,,,) = FEED.latestRoundData();
        if (roundId == latest) return true;
        (, uint256 nextAt) = _round(roundId + 1);
        uint80 phase = roundId >> 64;
        if (nextAt == 0 && phase != latest >> 64) (, nextAt) = _round(((phase + 1) << 64) | 1);
        return nextAt != 0 && nextAt >= moment;
    }

    function _round(uint80 roundId) internal view returns (int256 answer, uint256 updatedAt) {
        try FEED.getRoundData(roundId) returns (uint80, int256 a, uint256, uint256 at, uint80) {
            return (a, at);
        } catch {}
    }
}
