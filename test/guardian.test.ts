import { describe, expect, it, vi } from "vitest";
import type { ExtraAccount } from "../src/config.js";
import type { LighterReader } from "../src/lighter-api.js";
import {
  Guardian,
  type Action,
  type Attempt,
  type Call,
  type GuardedMarket,
  type GuardianChain,
  type Log,
} from "../src/guardian.js";

const market = (
  label: string,
  vault = "0x1000000000000000000000000000000000000001",
): GuardedMarket => ({
  id: 1n,
  label,
  vault: vault as `0x${string}`,
  market: "0x1000000000000000000000000000000000000002",
});
const HASH = "0xabc" as const;
const VAULT = "0x1000000000000000000000000000000000000001" as const;
const OTHER_VAULT = "0x1000000000000000000000000000000000000003" as const;
const refused = (reason: string): Attempt => ({ outcome: "refused", reason });
const sent = (action: Action, reverted = false): Attempt => ({
  outcome: "sent",
  hash: HASH,
  reverted,
  action,
});
const SENT = sent("emergencyExit");
const SENT_GUARD = sent("guard");

const reads = {
  baseStatus: async () => 3,
  lighterAccount: async () => 1,
  assetBalance: async () => 0n,
};

const PROTECTIONS = new Set<Action>(["emergencyExit", "guard"]);
const AFTER_PROTECTIONS = / (startWindDown|publicAlign|repeatClose|sellAfterTrigger|windDown\w+):/;

/** The tests of the protections do not see the calls that come after them. */
function protectionsOnly(attempt: GuardianChain["attempt"]): GuardianChain["attempt"] {
  return (market, call, onSubmitted) =>
    PROTECTIONS.has(call.action)
      ? attempt(market, call, onSubmitted)
      : Promise.resolve(refused("NothingToDo"));
}
const loggingTo =
  (logs: string[], all = false): Log =>
  (level, message) => {
    if (all || !AFTER_PROTECTIONS.test(message)) logs.push(`${level}: ${message}`);
  };

function nameOf(call: Call): string {
  switch (call.action) {
    case "guard":
      return `guard(${call.roundId})`;
    case "sellAfterTrigger":
      return `sellAfterTrigger(${call.maxAsset})`;
    case "windDownWithdraw":
      return `windDownWithdraw(${call.account}, ${call.amount})`;
    case "windDownDistribute":
      return `windDownDistribute(${call.onlyIfArrived ? "arrivals" : "any"})`;
    default:
      return call.action;
  }
}

type Answer = (action: Action, roundId: bigint) => Attempt | Error;

function setup(
  answer: Answer,
  options: {
    round?: bigint | null;
    balance?: bigint;
    status?: number;
    asset?: bigint;
    all?: boolean;
    now?: () => number;
    lighter?: LighterReader;
    extraAccounts?: ExtraAccount[];
  } = {},
) {
  const calls: string[] = [];
  const closedAccounts: number[] = [];
  const logs: string[] = [];
  const chain: GuardianChain = {
    ...reads,
    baseStatus: async () => options.status ?? 3,
    assetBalance: async () => options.asset ?? 0n,
    markets: async () => [market("ETH")],
    attempt: async (_market, call, onSubmitted) => {
      if (!options.all && !PROTECTIONS.has(call.action)) return refused("NothingToDo");
      const roundId = call.action === "guard" ? call.roundId : 0n;
      calls.push(nameOf(call));
      if (call.action === "windDownClose") closedAccounts.push(call.account);
      const result = answer(call.action, roundId);
      if (result instanceof Error) throw result;
      if (result.outcome === "sent") onSubmitted(HASH);
      return result;
    },
    roundThirtyMinutesAgo: vi.fn(async () => (options.round === undefined ? 42n : options.round)),
    balance: async () => options.balance ?? 10n ** 18n,
  };
  const guardian = new Guardian(chain, loggingTo(logs, options.all), {
    now: options.now,
    lighter: options.lighter,
    extraAccounts: options.extraAccounts,
  });
  return { guardian, calls, closedAccounts, logs, chain };
}

describe("Guardian", () => {
  it("sends emergencyExit when the vault accepts it, and nothing after it", async () => {
    const { guardian, calls, logs } = setup((action) =>
      action === "emergencyExit" ? SENT : refused("x"),
    );
    await guardian.pass();
    expect(calls).toEqual(["emergencyExit"]);
    expect(logs).toEqual([
      `info: ETH emergencyExit: submitted: ${HASH}`,
      `info: ETH emergencyExit: confirmed: ${HASH}`,
    ]);
  });

  it("sends guard with round 0 when the operator is silent", async () => {
    const { guardian, calls, chain } = setup((action, round) =>
      action === "emergencyExit"
        ? refused("PriceBelowTrigger")
        : round === 0n
          ? SENT_GUARD
          : refused("x"),
    );
    await guardian.pass();
    expect(calls).toEqual(["emergencyExit", "guard(0)"]);
    expect(chain.roundThirtyMinutesAgo).not.toHaveBeenCalled();
  });

  it("looks up the round of 30 minutes ago only when the vault asks for it", async () => {
    const { guardian, calls, chain } = setup((action, round) => {
      if (action === "emergencyExit") return refused("OperatorNotSilent");
      return round === 42n ? SENT_GUARD : refused("RiseNotSustained");
    });
    await guardian.pass();
    expect(calls).toEqual(["emergencyExit", "guard(0)", "guard(42)"]);
    expect(chain.roundThirtyMinutesAgo).toHaveBeenCalledTimes(1);
  });

  it("does not look up a round while the price is below the trigger", async () => {
    const { guardian, calls, chain } = setup((action) =>
      refused(action === "guard" ? "PriceBelowTrigger" : "OperatorNotSilent"),
    );
    await guardian.pass();
    expect(calls).toEqual(["emergencyExit", "guard(0)"]);
    expect(chain.roundThirtyMinutesAgo).not.toHaveBeenCalled();
  });

  it("does not try guard when the first checks of both already refuse", async () => {
    for (const reason of ["StatusForbids", "LighterStopped", "NothingToDo", "AlreadyTriggered"]) {
      const { guardian, calls } = setup(() => refused(reason));
      await guardian.pass();
      expect(calls).toEqual(["emergencyExit"]);
    }
  });

  it("tries guard without a round when the feed has none", async () => {
    const { guardian, calls } = setup(
      (action) => refused(action === "guard" ? "RiseNotSustained" : "OperatorNotSilent"),
      { round: null },
    );
    await guardian.pass();
    expect(calls).toEqual(["emergencyExit", "guard(0)"]);
  });

  it("sends nothing in a dry run, and says that the call would pass", async () => {
    const { guardian, logs } = setup((action) =>
      action === "emergencyExit" ? { outcome: "allowed" } : refused("x"),
    );
    await guardian.pass();
    expect(logs).toEqual(["info: ETH emergencyExit: would be accepted; not sent (dry run)"]);
  });

  it("says a refusal once, and again when the reason changes", async () => {
    let reason = "OperatorNotSilent";
    const { guardian, logs } = setup((action) =>
      refused(action === "guard" ? "PriceBelowTrigger" : reason),
    );
    await guardian.pass();
    await guardian.pass();
    expect(logs).toEqual([
      "info: ETH emergencyExit: refused: OperatorNotSilent",
      "info: ETH guard: refused: PriceBelowTrigger",
    ]);
    reason = "PriceBelowTrigger";
    await guardian.pass();
    expect(logs).toHaveLength(3);
    expect(logs[2]).toBe("info: ETH emergencyExit: refused: PriceBelowTrigger");
  });

  it("says every transaction, and a revert as a warning", async () => {
    let attempt: Attempt = SENT;
    const { guardian, logs } = setup((action) =>
      action === "emergencyExit" ? attempt : refused("x"),
    );
    await guardian.pass();
    attempt = sent("emergencyExit", true);
    await guardian.pass();
    expect(logs).toEqual([
      `info: ETH emergencyExit: submitted: ${HASH}`,
      `info: ETH emergencyExit: confirmed: ${HASH}`,
      `info: ETH emergencyExit: submitted: ${HASH}`,
      `warn: ETH emergencyExit: reverted: ${HASH}`,
    ]);
  });

  it("says the hash as soon as it is sent, and again what became of it", async () => {
    const logs: string[] = [];
    const results: Attempt[] = [
      { outcome: "pending", hash: HASH, action: "emergencyExit" },
      { outcome: "pending", hash: HASH, action: "emergencyExit" },
      SENT,
    ];
    const chain: GuardianChain = {
      ...reads,
      markets: async () => [market("ETH")],
      attempt: protectionsOnly(async (_m, _c, onSubmitted) => {
        if (results.length === 3) onSubmitted(HASH);
        return results.shift()!;
      }),
      roundThirtyMinutesAgo: async () => null,
      balance: async () => 10n ** 18n,
    };
    const guardian = new Guardian(chain, loggingTo(logs));
    await guardian.pass();
    await guardian.pass();
    await guardian.pass();
    expect(logs).toEqual([
      `info: ETH emergencyExit: submitted: ${HASH}`,
      `info: ETH emergencyExit: waiting for ${HASH}`,
      `info: ETH emergencyExit: confirmed: ${HASH}`,
    ]);
  });

  it("tells a transaction that was sent earlier under its own call", async () => {
    const logs: string[] = [];
    const guardPending: Attempt = { outcome: "pending", hash: HASH, action: "guard" };
    const results: Attempt[] = [guardPending, sent("guard")];
    const chain: GuardianChain = {
      ...reads,
      markets: async () => [market("ETH")],
      // The next pass starts from emergencyExit, whatever was sent before.
      attempt: protectionsOnly(async (_m, call) => {
        expect(call.action).toBe("emergencyExit");
        return results.shift()!;
      }),
      roundThirtyMinutesAgo: async () => null,
      balance: async () => 10n ** 18n,
    };
    const guardian = new Guardian(chain, loggingTo(logs));
    await guardian.pass();
    await guardian.pass();
    expect(logs).toEqual([
      `info: ETH guard: waiting for ${HASH}`,
      `info: ETH guard: confirmed: ${HASH}`,
    ]);
  });

  it("goes on to the next market when one cannot be checked, naming the error only", async () => {
    const logs: string[] = [];
    const seen: string[] = [];
    const chain: GuardianChain = {
      ...reads,
      markets: async () => [
        market("ETH", "0x1000000000000000000000000000000000000001"),
        market("BTC", "0x1000000000000000000000000000000000000003"),
      ],
      attempt: protectionsOnly(async (m) => {
        seen.push(m.label);
        if (m.label === "ETH") throw new TypeError("https://rpc.secret-key.test failed");
        return refused("NothingToDo");
      }),
      roundThirtyMinutesAgo: async () => null,
      balance: async () => 10n ** 18n,
    };
    await new Guardian(chain, loggingTo(logs)).pass();
    expect(seen).toEqual(["ETH", "BTC"]);
    expect(logs[0]).toBe("warn: ETH: not checked: TypeError");
  });

  it("warns once when the account is low on gas", async () => {
    const { guardian, logs } = setup(() => refused("NothingToDo"), { balance: 1n });
    await guardian.pass();
    await guardian.pass();
    expect(logs.filter((line) => line.includes("low on gas"))).toHaveLength(1);
  });

  describe("after the protections", () => {
    const NOTHING = (action: Action) =>
      action === "emergencyExit" ? refused("StatusForbids") : refused("NothingToDo");

    it("repairs the short that is larger than the asset when the vault is Normal", async () => {
      const { guardian, calls, logs } = setup(
        (action) => (action === "publicAlign" ? sent("publicAlign") : NOTHING(action)),
        { status: 0, all: true },
      );
      await guardian.pass();
      expect(calls).toContain("publicAlign");
      expect(calls).not.toContain("repeatClose");
      expect(logs).toContain(`info: ETH publicAlign: confirmed: ${HASH}`);
    });

    it("closes again in an emergency, and does not repair then", async () => {
      const { guardian, calls } = setup(
        (action) => (action === "repeatClose" ? sent("repeatClose") : NOTHING(action)),
        { status: 2, all: true },
      );
      await guardian.pass();
      expect(calls).toContain("repeatClose");
      expect(calls).not.toContain("publicAlign");
    });

    it("neither repairs nor closes again with no short", async () => {
      const { guardian, calls } = setup(NOTHING, { status: 3, all: true });
      await guardian.pass();
      expect(calls).not.toContain("publicAlign");
      expect(calls).not.toContain("repeatClose");
    });

    it("sells the asset that the vault holds, all of it for the vault to limit", async () => {
      const { guardian, calls, logs } = setup(
        (action) => (action === "sellAfterTrigger" ? sent("sellAfterTrigger") : NOTHING(action)),
        { asset: 100n, all: true },
      );
      await guardian.pass();
      expect(calls).toContain("sellAfterTrigger(100)");
      expect(logs).toContain(`info: ETH sellAfterTrigger: confirmed: ${HASH}`);
    });

    it("does not try to sell when the vault holds no asset", async () => {
      const { guardian, calls } = setup(NOTHING, { asset: 0n, all: true });
      await guardian.pass();
      expect(calls.filter((call) => call.startsWith("sell"))).toEqual([]);
    });

    it("sells in halves while the price limit refuses the amount", async () => {
      const { guardian, calls } = setup(
        (action) => (action === "sellAfterTrigger" ? refused("PriceTooLow") : NOTHING(action)),
        { asset: 100n, all: true },
      );
      await guardian.pass();
      expect(calls.filter((call) => call.startsWith("sell"))).toEqual([
        "sellAfterTrigger(100)",
        "sellAfterTrigger(50)",
        "sellAfterTrigger(25)",
        "sellAfterTrigger(12)",
        "sellAfterTrigger(6)",
        "sellAfterTrigger(3)",
        "sellAfterTrigger(1)",
      ]);
    });

    it("halves the sale too when the router says it received too little", async () => {
      const { guardian, calls } = setup(
        (action) =>
          action === "sellAfterTrigger" ? refused("Too little received") : NOTHING(action),
        { asset: 100n, all: true },
      );
      await guardian.pass();
      expect(calls.filter((call) => call.startsWith("sell"))).toHaveLength(7);
    });

    it("stops halving at the first answer that is not a price limit", async () => {
      let tried = 0;
      const { guardian, calls } = setup(
        (action) =>
          action === "sellAfterTrigger"
            ? ++tried === 1
              ? refused("PriceTooLow")
              : sent("sellAfterTrigger")
            : NOTHING(action),
        { asset: 100n, all: true },
      );
      await guardian.pass();
      expect(calls.filter((call) => call.startsWith("sell"))).toEqual([
        "sellAfterTrigger(100)",
        "sellAfterTrigger(50)",
      ]);
    });

    it("goes on to the sale when the repair fails", async () => {
      const { guardian, calls, logs } = setup(
        (action) => {
          if (action === "publicAlign") return new Error("rpc down");
          return action === "sellAfterTrigger" ? sent("sellAfterTrigger") : NOTHING(action);
        },
        { status: 0, asset: 10n, all: true },
      );
      await guardian.pass();
      expect(calls).toContain("sellAfterTrigger(10)");
      expect(logs.some((line) => line.startsWith("warn: ETH: not checked"))).toBe(true);
    });

    it("does not protect or repair a vault in a wind-down", async () => {
      const { guardian, calls } = setup(NOTHING, { status: 4, asset: 10n, all: true });
      await guardian.pass();
      for (const action of ["emergencyExit", "guard(0)", "publicAlign", "sellAfterTrigger(10)"]) {
        expect(calls).not.toContain(action);
      }
    });
  });

  describe("the start of the wind-down", () => {
    it("starts it when the vault accepts, also when Chainlink gives no price", async () => {
      const { guardian, calls, logs } = setup(
        (action) => (action === "startWindDown" ? sent("startWindDown") : refused("PriceStale")),
        { all: true },
      );
      await guardian.pass();
      expect(calls).toContain("startWindDown");
      expect(logs).toContain(`info: ETH startWindDown: confirmed: ${HASH}`);
    });

    it("says once that it is not allowed yet", async () => {
      const { guardian, logs } = setup(
        (action) =>
          action === "startWindDown" ? refused("WindDownNotAllowed") : refused("NothingToDo"),
        { all: true },
      );
      await guardian.pass();
      await guardian.pass();
      expect(logs.filter((line) => line.includes("WindDownNotAllowed"))).toEqual([
        "info: ETH startWindDown: refused: WindDownNotAllowed",
      ]);
    });
  });

  describe("the wind-down", () => {
    const answers =
      (given: Partial<Record<Action, Attempt | Error>>): Answer =>
      (action) =>
        given[action] ?? refused("NothingToDo");
    const WIND_DOWN = { status: 4, all: true };

    it("closes the main account again every half hour, and not in between", async () => {
      let clock = 0;
      const { guardian, calls } = setup(answers({ windDownClose: sent("windDownClose") }), {
        ...WIND_DOWN,
        now: () => clock,
      });
      const closes = () => calls.filter((call) => call === "windDownClose").length;
      await guardian.pass();
      clock = 29 * 60_000;
      await guardian.pass();
      expect(closes()).toBe(1);
      clock = 30 * 60_000;
      await guardian.pass();
      expect(closes()).toBe(2);
    });

    it("closes again when the transaction reverted, and not when Lighter has stopped", async () => {
      const reverted = setup(answers({ windDownClose: sent("windDownClose", true) }), WIND_DOWN);
      await reverted.guardian.pass();
      await reverted.guardian.pass();
      expect(reverted.calls.filter((call) => call === "windDownClose")).toHaveLength(2);

      const stopped = setup(answers({ windDownClose: refused("LighterStopped") }), WIND_DOWN);
      await stopped.guardian.pass();
      await stopped.guardian.pass();
      expect(stopped.calls.filter((call) => call === "windDownClose")).toHaveLength(1);
    });

    it("sells the asset of the vault, and shares what arrived", async () => {
      const { guardian, calls } = setup(
        answers({
          windDownSell: sent("windDownSell"),
          windDownDistribute: sent("windDownDistribute"),
        }),
        { ...WIND_DOWN, asset: 10n },
      );
      await guardian.pass();
      expect(calls).toEqual(["windDownClose", "windDownSell", "windDownDistribute(arrivals)"]);
    });

    it("does not sell without asset, and does not start or protect anything", async () => {
      const { guardian, calls } = setup(answers({}), WIND_DOWN);
      await guardian.pass();
      expect(calls.filter((call) => call.startsWith("windDownSell"))).toEqual([]);
      expect(calls).not.toContain("startWindDown");
    });

    it("sells in halves while the price limit refuses it", async () => {
      const { guardian, calls } = setup(answers({ windDownSell: refused("PriceTooLow") }), {
        ...WIND_DOWN,
        asset: 8n,
      });
      await guardian.pass();
      expect(calls.filter((call) => call === "windDownSell")).toHaveLength(4);
    });

    it("tries the distribution without arrivals only every quarter of an hour", async () => {
      let clock = 0;
      const { guardian, calls } = setup(answers({}), { ...WIND_DOWN, now: () => clock });
      const unasked = () => calls.filter((call) => call === "windDownDistribute(any)").length;
      await guardian.pass();
      expect(unasked()).toBe(1);
      clock = 14 * 60_000;
      await guardian.pass();
      expect(unasked()).toBe(1);
      clock = 15 * 60_000;
      await guardian.pass();
      expect(unasked()).toBe(2);
    });

    describe("withdrawing from Lighter", () => {
      const reading = (amount: bigint | Error) => {
        const availableBalance = vi.fn(async () => {
          if (amount instanceof Error) throw amount;
          return amount;
        });
        return { lighter: { availableBalance } satisfies LighterReader, availableBalance };
      };
      const closes = answers({
        windDownClose: sent("windDownClose"),
        windDownWithdraw: sent("windDownWithdraw"),
      });

      it("asks for the balance that the API gives, after the short is closed", async () => {
        const { lighter, availableBalance } = reading(5_000_000n);
        const { guardian, calls } = setup(closes, { ...WIND_DOWN, lighter });
        await guardian.pass();
        expect(calls.indexOf("windDownClose")).toBeLessThan(
          calls.indexOf("windDownWithdraw(1, 5000000)"),
        );
        expect(availableBalance).toHaveBeenCalledWith(1);
      });

      it("waits for the close, so the first pass does not withdraw when the close was not sent", async () => {
        const { lighter, availableBalance } = reading(5_000_000n);
        const { guardian, calls } = setup(answers({}), { ...WIND_DOWN, lighter });
        await guardian.pass();
        expect(calls.some((call) => call.startsWith("windDownWithdraw"))).toBe(false);
        expect(availableBalance).not.toHaveBeenCalled();
      });

      it("asks for nothing when the account has nothing to take", async () => {
        const { lighter } = reading(0n);
        const { guardian, calls } = setup(closes, { ...WIND_DOWN, lighter });
        await guardian.pass();
        expect(calls.some((call) => call.startsWith("windDownWithdraw"))).toBe(false);
      });

      it("asks the API for the balance only once a minute", async () => {
        let clock = 0;
        const { lighter, availableBalance } = reading(0n);
        const { guardian } = setup(closes, { ...WIND_DOWN, lighter, now: () => clock });
        await guardian.pass();
        clock = 59_000;
        await guardian.pass();
        expect(availableBalance).toHaveBeenCalledTimes(1);
        clock = 60_000;
        await guardian.pass();
        expect(availableBalance).toHaveBeenCalledTimes(2);
      });

      it("asks again only after half an hour", async () => {
        let clock = 0;
        const { lighter } = reading(5_000_000n);
        const { guardian, calls } = setup(closes, { ...WIND_DOWN, lighter, now: () => clock });
        const asked = () => calls.filter((call) => call.startsWith("windDownWithdraw")).length;
        await guardian.pass();
        clock = 29 * 60_000;
        await guardian.pass();
        expect(asked()).toBe(1);
        clock = 30 * 60_000;
        await guardian.pass();
        expect(asked()).toBe(2);
      });

      it("closes and drains the accounts that the settings name for this vault, each once in a half hour", async () => {
        const { lighter, availableBalance } = reading(5_000_000n);
        const { guardian, calls, closedAccounts } = setup(closes, {
          ...WIND_DOWN,
          lighter,
          extraAccounts: [
            { vault: VAULT, account: 7 },
            { vault: VAULT.toUpperCase().replace("0X", "0x") as `0x${string}`, account: 1 },
            { vault: OTHER_VAULT, account: 99 },
          ],
        });
        await guardian.pass();
        await guardian.pass();
        // The main account is 1. The account of another vault is not touched through this one.
        expect(closedAccounts).toEqual([1, 7]);
        expect(calls.filter((call) => call.startsWith("windDownWithdraw"))).toEqual([
          "windDownWithdraw(1, 5000000)",
          "windDownWithdraw(7, 5000000)",
        ]);
        expect(availableBalance).toHaveBeenCalledWith(7);
        expect(availableBalance).not.toHaveBeenCalledWith(99);
      });

      it("does not take the result of an earlier transaction for its own", async () => {
        const { lighter } = reading(5_000_000n);
        const earlier: Attempt = { outcome: "pending", hash: HASH, action: "windDownClose" };
        const { guardian, calls } = setup(
          answers({ windDownClose: earlier, windDownWithdraw: earlier }),
          { ...WIND_DOWN, lighter },
        );
        await guardian.pass();
        await guardian.pass();
        // Nothing was sent by these calls, so the close is asked again and no withdrawal waits.
        expect(calls.filter((call) => call === "windDownClose")).toHaveLength(2);
        expect(calls.some((call) => call.startsWith("windDownWithdraw"))).toBe(false);
      });

      it("does not ask Lighter once it has stopped", async () => {
        const { lighter, availableBalance } = reading(5_000_000n);
        const { guardian } = setup(answers({ windDownClose: refused("LighterStopped") }), {
          ...WIND_DOWN,
          lighter,
        });
        await guardian.pass();
        expect(availableBalance).not.toHaveBeenCalled();
      });

      it("goes on to the distribution when the API cannot be reached, naming the error only", async () => {
        const { lighter } = reading(new TypeError("https://api.secret-key.test down"));
        const { guardian, calls, logs } = setup(closes, { ...WIND_DOWN, lighter });
        await guardian.pass();
        expect(calls).toContain("windDownDistribute(arrivals)");
        expect(logs).toContain("warn: ETH: not checked: TypeError");
      });
    });
  });
});
