import type { ExtraAccount } from "./config.js";
import { describeError } from "./errors.js";
import type { LighterReader } from "./lighter-api.js";

export interface GuardedMarket {
  id: bigint;
  label: string;
  vault: `0x${string}`;
  /** The contract with the terms of the market, where its price feed is named. */
  market: `0x${string}`;
}

/** One call to a vault, with its arguments. */
export type Call =
  | { action: "emergencyExit" | "publicAlign" | "repeatClose" | "startWindDown" }
  | { action: "guard"; roundId: bigint }
  | { action: "sellAfterTrigger" | "windDownSell"; maxAsset: bigint; minOut: bigint }
  | { action: "windDownClose"; account: number }
  | { action: "windDownWithdraw"; account: number; amount: bigint }
  /** With `onlyIfArrived`, the call is sent only when the simulation shares USDG or asset. */
  | { action: "windDownDistribute"; onlyIfArrived: boolean };

export type Action = Call["action"];

/** What came of one call that the vault may refuse. */
export type Attempt =
  | { outcome: "refused"; reason: string }
  /** The call would pass, and nothing was sent because the guardian only simulates. */
  | { outcome: "allowed" }
  | { outcome: "sent"; hash: `0x${string}`; reverted: boolean; action: Action }
  /**
   * A transaction was sent and has no receipt yet. Nothing more is sent to this vault meanwhile.
   * `action` is the call of that transaction, which may not be the one that was asked for.
   */
  | { outcome: "pending"; hash: `0x${string}`; action: Action };

/** What the guardian needs from the chain. */
export interface GuardianChain {
  markets(): Promise<GuardedMarket[]>;
  /**
   * Simulates the call, and sends it when the vault would accept it.
   * `onSubmitted` gets the hash as soon as the transaction is sent, before its receipt is awaited.
   */
  attempt(
    market: GuardedMarket,
    call: Call,
    onSubmitted: (hash: `0x${string}`) => void,
  ): Promise<Attempt>;
  /** The base status of the vault: 0 Normal, 1 Held, 2 Emergency, 3 NoShort, 4 WindDown. */
  baseStatus(market: GuardedMarket): Promise<number>;
  /** Index of the main Lighter account of the vault. */
  lighterAccount(market: GuardedMarket): Promise<number>;
  /** The asset that the vault holds. */
  assetBalance(market: GuardedMarket): Promise<bigint>;
  /** The Chainlink round that was the price 30 minutes before the latest block. Null if not found. */
  roundThirtyMinutesAgo(market: GuardedMarket): Promise<bigint | null>;
  /** Wei of the account that pays for the calls. */
  balance(): Promise<bigint>;
}

export type Log = (level: "info" | "warn", message: string) => void;

/**
 * Refusals after which guard() is refused too, because both start from the same checks: the vault is
 * not running on its short, Lighter stopped, there is no short, or a protection was used already.
 */
const REFUSED_FOR_BOTH = new Set([
  "StatusForbids",
  "LighterStopped",
  "NothingToDo",
  "AlreadyTriggered",
]);

const STATUS_NORMAL = 0;
const STATUS_EMERGENCY = 2;
const STATUS_WIND_DOWN = 4;

/** A sale that the price limit refuses is tried again with half, this many times. */
const SALE_HALVINGS = 6;

/** What the vault, or the router that it trades with, says when the price of a sale is too low. */
const PRICE_REFUSALS = new Set(["PriceTooLow", "Too little received"]);

/**
 * Money can reach the vault without a call to it, or only fill tickets, so a distribution that the
 * simulation does not show is still tried this often.
 */
const DISTRIBUTE_EVERY_MS = 15 * 60_000;

/** A close at Lighter that was sent is sent again after this long, in case Lighter refused it. */
const CLOSE_EVERY_MS = 30 * 60_000;

/** A withdrawal that was asked for is not asked for again before Lighter had this long to do it. */
const WITHDRAW_EVERY_MS = 30 * 60_000;

/** The API of Lighter is asked for the balance of an account at most this often. */
const BALANCE_EVERY_MS = 60_000;

/** Below this the account may not pay for another call. */
const LOW_BALANCE_WEI = 10n ** 15n;

/**
 * Calls the functions that anyone may call on every market, as soon as the vault accepts them: the
 * protections emergencyExit() and guard(), and the steps after them. The vault decides: the guardian
 * simulates each call, and sends it only when the simulation passes. It holds no role, and a call that
 * it sends cannot do more than anyone else's.
 */
export class Guardian {
  private readonly said = new Map<string, string>();
  private lowBalance = false;
  /** When the close of an account, as `vault:account`, was last sent by this run. */
  private readonly closedAt = new Map<string, number>();
  private readonly distributedAt = new Map<string, number>();
  private readonly withdrawnAt = new Map<string, number>();
  private readonly balanceAskedAt = new Map<string, number>();
  /** Vaults whose Lighter has stopped for good: it takes no command any more. */
  private readonly stopped = new Set<string>();
  private readonly now: () => number;
  private readonly lighter: LighterReader | undefined;
  private readonly extraAccounts: ExtraAccount[];

  constructor(
    private readonly chain: GuardianChain,
    private readonly log: Log,
    options: {
      now?: (() => number) | undefined;
      lighter?: LighterReader | undefined;
      /** Lighter accounts of each vault besides its main one. */
      extraAccounts?: ExtraAccount[] | undefined;
    } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.lighter = options.lighter;
    this.extraAccounts = options.extraAccounts ?? [];
  }

  async pass(): Promise<void> {
    await this.checkBalance();
    for (const market of await this.chain.markets()) {
      try {
        await this.watch(market);
      } catch (error) {
        this.log("warn", `${market.label}: not checked: ${describeError(error)}`);
      }
    }
  }

  private async watch(market: GuardedMarket): Promise<void> {
    const status = await this.chain.baseStatus(market);
    if (status === STATUS_WIND_DOWN) {
      await this.step(market, () => this.close(market));
      await this.step(market, () => this.withdraw(market));
      await this.step(market, () => this.sell(market, "windDownSell"));
      await this.step(market, () => this.distribute(market));
      return;
    }
    await this.step(market, () => this.protect(market));
    await this.step(market, () => this.repair(market, status));
    await this.step(market, () => this.sell(market, "sellAfterTrigger"));
    await this.step(market, () => this.startWindDown(market));
  }

  /** A step that fails does not keep the next ones from running. */
  private async step(market: GuardedMarket, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.log("warn", `${market.label}: not checked: ${describeError(error)}`);
    }
  }

  private async protect(market: GuardedMarket): Promise<void> {
    const exit = await this.attempt(market, { action: "emergencyExit" });
    this.report(market, "emergencyExit", exit);
    if (exit.outcome !== "refused") return;
    if (REFUSED_FOR_BOTH.has(exit.reason)) return;

    // Without reports for two hours the vault takes any round; otherwise it wants the one of 30
    // minutes ago, which is only worth looking up once the price is above the trigger.
    let guard = await this.attempt(market, { action: "guard", roundId: 0n });
    if (guard.outcome === "refused" && guard.reason === "RiseNotSustained") {
      const round = await this.chain.roundThirtyMinutesAgo(market);
      if (round !== null) guard = await this.attempt(market, { action: "guard", roundId: round });
    }
    this.report(market, "guard", guard);
  }

  /** Closes again in an emergency, and repairs a short that is larger than the asset. */
  private async repair(market: GuardedMarket, status: number): Promise<void> {
    if (status === STATUS_EMERGENCY) {
      this.report(market, "repeatClose", await this.attempt(market, { action: "repeatClose" }));
    }
    if (status === STATUS_NORMAL) {
      this.report(market, "publicAlign", await this.attempt(market, { action: "publicAlign" }));
    }
  }

  /** Reads no price, so it also runs when Chainlink is down. The vault says when it may start. */
  private async startWindDown(market: GuardedMarket): Promise<void> {
    this.report(market, "startWindDown", await this.attempt(market, { action: "startWindDown" }));
  }

  /** The main account of the vault, and the others that the settings name for this vault. */
  private async accounts(market: GuardedMarket): Promise<number[]> {
    const main = await this.chain.lighterAccount(market);
    const extra = this.extraAccounts
      .filter((entry) => entry.vault.toLowerCase() === market.vault.toLowerCase())
      .map((entry) => entry.account)
      .filter((account) => account !== main);
    return [main, ...new Set(extra)];
  }

  /**
   * Cancels the orders and closes the short at Lighter, for each account, and again every half hour:
   * Lighter only queues the command, and nothing on the chain says whether it was carried out.
   */
  private async close(market: GuardedMarket): Promise<void> {
    if (this.stopped.has(market.vault)) return;
    for (const account of await this.accounts(market)) {
      const key = `${market.vault}:${account}`;
      const last = this.closedAt.get(key);
      if (last !== undefined && this.now() - last < CLOSE_EVERY_MS) continue;
      const { attempt, submitted } = await this.submit(market, {
        action: "windDownClose",
        account,
      });
      this.report(market, "windDownClose", attempt);
      if (attempt.outcome === "refused" && attempt.reason === "LighterStopped") {
        this.stopped.add(market.vault);
        return;
      }
      // Only a transaction of this call counts: the result may be that of an earlier one.
      if (submitted && !(attempt.outcome === "sent" && attempt.reverted)) {
        this.closedAt.set(key, this.now());
      }
    }
  }

  /**
   * Asks Lighter for the balance that each account may take out, once its short is closed. The balance
   * is not on the chain, so it comes from the API of Lighter.
   */
  private async withdraw(market: GuardedMarket): Promise<void> {
    if (!this.lighter || this.stopped.has(market.vault)) return;
    for (const account of await this.accounts(market)) {
      const key = `${market.vault}:${account}`;
      if (!this.closedAt.has(key)) continue;
      const last = this.withdrawnAt.get(key);
      if (last !== undefined && this.now() - last < WITHDRAW_EVERY_MS) continue;
      const asked = this.balanceAskedAt.get(key);
      if (asked !== undefined && this.now() - asked < BALANCE_EVERY_MS) continue;
      this.balanceAskedAt.set(key, this.now());
      const amount = await this.lighter.availableBalance(account);
      if (amount === 0n) continue;
      const { attempt, submitted } = await this.submit(market, {
        action: "windDownWithdraw",
        account,
        amount,
      });
      if (submitted) this.withdrawnAt.set(key, this.now());
      this.report(market, "windDownWithdraw", attempt);
    }
  }

  /** Shares what arrived, and tries again now and then for what the simulation cannot show. */
  private async distribute(market: GuardedMarket): Promise<void> {
    const arrivals = await this.submit(market, {
      action: "windDownDistribute",
      onlyIfArrived: true,
    });
    let { attempt, submitted } = arrivals;
    const last = this.distributedAt.get(market.vault);
    const due = last === undefined || this.now() - last >= DISTRIBUTE_EVERY_MS;
    if (attempt.outcome === "refused" && attempt.reason === "NothingToDo" && due) {
      this.distributedAt.set(market.vault, this.now());
      ({ attempt, submitted } = await this.submit(market, {
        action: "windDownDistribute",
        onlyIfArrived: false,
      }));
    }
    if (submitted) this.distributedAt.set(market.vault, this.now());
    this.report(market, "windDownDistribute", attempt);
  }

  /** Sells in one call as much as the vault allows, and in halves while the price limit refuses it. */
  private async sell(market: GuardedMarket, action: "sellAfterTrigger" | "windDownSell") {
    let maxAsset = await this.chain.assetBalance(market);
    let attempt: Attempt | null = null;
    for (let tries = 0; maxAsset > 0n && tries <= SALE_HALVINGS; tries++) {
      attempt = await this.attempt(market, { action, maxAsset, minOut: 0n });
      if (attempt.outcome !== "refused" || !PRICE_REFUSALS.has(attempt.reason)) break;
      maxAsset /= 2n;
    }
    if (attempt) this.report(market, action, attempt);
  }

  /** Like `attempt`, and says whether a transaction was sent by this call. */
  private async submit(
    market: GuardedMarket,
    call: Call,
  ): Promise<{ attempt: Attempt; submitted: boolean }> {
    let submitted = false;
    const attempt = await this.chain.attempt(market, call, (hash) => {
      submitted = true;
      this.log("info", `${market.label} ${call.action}: submitted: ${hash}`);
    });
    return { attempt, submitted };
  }

  private attempt(market: GuardedMarket, call: Call): Promise<Attempt> {
    return this.chain.attempt(market, call, (hash) =>
      this.log("info", `${market.label} ${call.action}: submitted: ${hash}`),
    );
  }

  /** Says what happened, once: a refusal that repeats every pass is not said again. */
  private report(market: GuardedMarket, asked: Action, attempt: Attempt): void {
    // A transaction that was sent earlier is told under its own call, not the one asked for now.
    const action =
      attempt.outcome === "sent" || attempt.outcome === "pending" ? attempt.action : asked;
    const text =
      attempt.outcome === "refused"
        ? `refused: ${attempt.reason}`
        : attempt.outcome === "allowed"
          ? "would be accepted; not sent (dry run)"
          : attempt.outcome === "pending"
            ? `waiting for ${attempt.hash}`
            : `${attempt.reverted ? "reverted" : "confirmed"}: ${attempt.hash}`;
    const key = `${market.vault}:${action}`;
    // A transaction is always said: it is the one thing that is not a repeat.
    if (attempt.outcome !== "sent" && this.said.get(key) === text) return;
    this.said.set(key, attempt.outcome === "sent" ? "" : text);
    this.log(
      attempt.outcome === "sent" && attempt.reverted ? "warn" : "info",
      `${market.label} ${action}: ${text}`,
    );
  }

  private async checkBalance(): Promise<void> {
    const low = (await this.chain.balance()) < LOW_BALANCE_WEI;
    if (low && !this.lowBalance) {
      this.log("warn", "The account is low on gas: calls stop when it is empty");
    }
    this.lowBalance = low;
  }
}
