# Gedho guardian

The public guardian of Gedho. It calls `guard()` and `emergencyExit()` on a vault when the contract accepts them, and then the steps after them: selling the asset, repairing a short that does not match, closing again in Emergency, and running the wind-down to the end. All of these functions are open to anyone, so that the safety of the short and of the funds does not depend on the team's bots: if the operator bot and the team's guardian stop, anyone can run this program with their own account. That is why the code is open.

The guardian has no role, holds no funds, and makes no decisions: the contract judges the conditions. The guardian simulates every call, and only sends it when the simulation passes. Its account only pays gas.

```bash
pnpm install
cp .env.example .env     # GEDHO_MARKETS_ADDRESS and GUARDIAN_PRIVATE_KEY are required
pnpm build && pnpm start
pnpm lint && pnpm test
pnpm build:chain && pnpm test:fork   # fork of Robinhood Chain (needs Foundry and a network)
```

With Docker: `docker build -t gedho-guardian . && docker run --env-file .env gedho-guardian`.

## What it does

Every `GUARDIAN_INTERVAL_SECONDS` seconds, for every market in GedhoMarkets (closed ones too):

1. Simulates `emergencyExit()`. If it passes, sends it. The conditions: status Normal, Lighter running, a short open, no valid report for 2 hours, and the price `emergencyRiseBps` (48%) above the price at which the book stood at 2x.
2. If it is refused, and the refusal is not one that also refuses `guard()` (`StatusForbids`, `LighterStopped`, `NothingToDo`, `AlreadyTriggered`), simulates `guard(0)`. It passes when the operator has been silent for 2 hours and the price is above `guardRiseBps` (36%). If the contract answers `RiseNotSustained`, the guardian looks for the Chainlink round in force exactly 30 minutes before the latest block and simulates `guard(round)`: the caller names the round, and the contract checks that the 24% rise has lasted that long. The round is found with a binary search (about ten reads). If there is no such round, or reading the feed fails, `guard(round)` is not sent; an RPC failure is logged as an error, not as a refusal of the contract.

A trigger can only be used once until the status recovers, so after it is sent the contract refuses the same call (`AlreadyTriggered`). A refusal is logged once, and logged again when its reason changes.

The hash is logged (`submitted`) as soon as the transaction is sent, before its receipt is awaited. While a transaction to a vault has no receipt, the guardian sends nothing else to that vault (`waiting for <hash>`); after 10 minutes without a receipt the transaction is taken as lost and the vault is tried again. The result is logged as `confirmed`, or `reverted` (`WARN`).

## After a trigger

First the base status of the vault is read. As long as it is not the wind-down, after the two steps above:

- `repeatClose()`, when the status is Emergency: sends the close order again while reports still show a short. The contract refuses it while a vault command is open.
- `publicAlign()`, when the status is Normal: closes the short in excess of the asset when the operator has not repaired the difference for 30 minutes. The contract judges those 30 minutes.
- `sellAfterTrigger()`, when the vault holds asset: sells the asset that no longer has a short, as much as the contract allows. The contract guards the limit price. If the price is refused, either by the vault (`PriceTooLow`) or by the swap router ("Too little received"), the amount is halved and tried again, up to six times.
- `startWindDown()`: reads no price, so it still runs when Chainlink is down. The contract accepts it after more than 14 days without a valid report, or when Lighter has declared that it stopped.

Every call is simulated first, and one step that fails does not stop the next.

## Wind-down

Once the status of the vault is WindDown, the guardian only runs the wind-down steps, in this order on every round:

1. `windDownClose(account)`: removes the API keys, cancels orders, and closes the short of the main account (and of the accounts in `GUARDIAN_EXTRA_ACCOUNTS`). Lighter only queues this command and its result is not visible on chain, so the guardian sends it for each account and repeats it every 30 minutes, so that no short is left open if Lighter refuses the first command (it is also sent again at once if the transaction fails). If Lighter has already stopped, the contract refuses it (`LighterStopped`) and the guardian does not try again.
2. `windDownWithdraw(account, amount)`: after that account is closed, withdraws the balance that may be taken. The balance of a Lighter account cannot be read over RPC, so the amount comes from the public Lighter API (`LIGHTER_API_URL`, no key); this is the only thing outside RPC, so the wind-down runs on RPC plus the public Lighter API, only for the amount to withdraw. The API is asked at most once a minute per account, and a withdrawal request is not repeated within 30 minutes of being sent. If the API cannot be reached, this step is skipped and logged as an error, and the other steps still run. If Lighter has already stopped, this step is skipped.
3. `windDownSell`: sells the asset of the vault, halving like `sellAfterTrigger`. After 30 days the contract refuses it (`AssetShared`) and the asset is shared out as it is.
4. `windDownDistribute()`: shares out the money that arrived. Sent as soon as its simulation shows something to share, and otherwise at least every 15 minutes (filling waiting tickets does not show in the result of its simulation).

The user side (`windDownClaim`, `windDownRedeem`) is in the app.

A failure that does not come from the contract (RPC down, overload) is not taken as a refusal: the check of that market is repeated on the next round, and the other markets are still checked. The guardian does not stop because the chain is down for a while. Errors are logged with their name and viem's short message (for example, not enough gas balance); URLs are dropped because an RPC URL can hold a key.

`GUARDIAN_DRY_RUN=1`: only simulates and logs the calls that would be accepted, without sending.

## Chain

`CHAIN_ID` (default 4663, Robinhood Chain) and `RPC_URL` set the network, so the guardian can run on a test network with its own GedhoMarkets. At start the guardian checks that the RPC serves that chain, and stops with an error if it does not.

## Lighter accounts and the API

`GUARDIAN_EXTRA_ACCOUNTS` (empty by default) adds Lighter accounts of a vault besides its main account, for `windDownClose` and `windDownWithdraw`. The form is `vaultAddress:accountIndex`, separated by commas, for example `0xVaultA:7,0xVaultA:12,0xVaultB:3`: an account is only used through the vault it names, so an account of vault A is never used through vault B. The guardian cannot find those other accounts on its own.

## Gas account

Use a dedicated account with a little ETH. When its balance is below 0.001 ETH, the guardian logs a warning once. Without gas, no call is sent. The key needs no role, and never goes into the repository.

## ABI

`src/abi.ts` holds the part of the ABI that the guardian uses, copied from the ABI of the Gedho contracts (`GedhoVault`, `GedhoMarkets`, `GedhoMarket`) in [gedho-labs/contracts](https://github.com/gedho-labs/contracts), with every vault error so that refusals can be named. Do not edit it by hand; copy it again when a function or error changes.

## Tests

`pnpm test` uses a mock chain in memory: the order of attempts, when a round is looked for, logs that do not repeat, and markets that fail to be read. `pnpm test:fork` runs Anvil as a fork of Robinhood Chain and calls the real guardian through its RPC, with the real Chainlink ETH/USD feed:

- Price below the limit: no transaction.
- Price 50% above the price at 2x, operator still reporting: `guard()` is sent with the round of 30 minutes ago, and not sent again.
- Price 60% above, no report for 3 hours: `emergencyExit()` is sent, `guard()` is not.
- Price 40% above, no report for 3 hours: `guard()` is sent without a round.
- Dry run: no transaction. A vault that is not Normal is left alone.

The second fork test (`test/steps.fork.test.ts`) checks the steps after: `publicAlign()` only after 30 minutes, `repeatClose()` only while there is a short, `sellAfterTrigger()` only after a trigger and in halves when the price refuses, `startWindDown()` only after 14 days without a report or when Lighter stops, and the wind-down from `startWindDown()` to `windDownDistribute()` over RPC, without the operator, the indexer, or the Gedho API. The only addition is the public Lighter API, only for the amount to withdraw (replaced by a canned answer in the test). When the Chainlink feed is made to stop, only `startWindDown()` still runs, because it uses no price; sales are refused with `PriceStale` and run again as soon as the feed is back.

The real vault is not deployed on any chain yet, so the fork tests use `VaultStandIn` and `VaultSteps` (`test/chain/src`): contracts that check the same conditions (status, price rise against the price at 2x, 2 hours of silence, the round of 30 minutes ago as in `ChainlinkRounds.inForce`) against the real feed, and refuse with the same errors, but only record the calls. What they do not check: a stale price or one that strays from the pool, Lighter stopping, and real trades and orders, so the gas estimate for a real transaction is not tested yet. Tests against the real vault wait until that vault is deployed on a test network.

## License

MIT, see [LICENSE](LICENSE).
