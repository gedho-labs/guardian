import { describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import type { Call, GuardedMarket } from "../src/guardian.js";
import { ViemGuardianChain, type GuardianClient } from "../src/viem-chain.js";

const HASH = "0xabc" as const;
const MINUTE = 60_000;
const market: GuardedMarket = {
  id: 1n,
  label: "ETH",
  vault: "0x1000000000000000000000000000000000000001",
  market: "0x1000000000000000000000000000000000000002",
};
const config: Config = {
  rpcUrl: "http://127.0.0.1:8545",
  lighterApiUrl: "http://127.0.0.1:8080/api/v1",
  chainId: 4663,
  extraAccounts: [],
  marketsAddress: "0x1000000000000000000000000000000000000009",
  privateKey: `0x${"ab".repeat(32)}`,
  intervalSeconds: 10,
  dryRun: false,
};

function setup() {
  const state = { receipt: "none" as "none" | "success" | "down", clock: 0 };
  const client = {
    simulateContract: vi.fn(async () => ({})),
    estimateContractGas: vi.fn(async () => 1_000_000n),
    writeContract: vi.fn<(request?: unknown) => Promise<`0x${string}`>>(async () => HASH),
    waitForTransactionReceipt: vi.fn(async () => {
      throw new Error("timeout");
    }),
    getChainId: vi.fn(async () => 4663),
    getTransactionReceipt: vi.fn(async () => {
      if (state.receipt === "success") return { status: "success" };
      throw new Error(state.receipt === "down" ? "down" : "not found");
    }),
  };
  const chain = new ViemGuardianChain(
    config,
    () => state.clock,
    client as unknown as GuardianClient,
  );
  const submitted: string[] = [];
  const attempt = () =>
    chain.attempt(market, { action: "emergencyExit" }, (hash) => submitted.push(hash));
  return { state, client, attempt, submitted };
}

describe("ViemGuardianChain.attempt", () => {
  it("gives the hash at once, and is pending when the receipt does not come", async () => {
    const { client, attempt, submitted } = setup();
    expect(await attempt()).toEqual({ outcome: "pending", hash: HASH, action: "emergencyExit" });
    expect(submitted).toEqual([HASH]);
    expect(client.writeContract).toHaveBeenCalledTimes(1);
  });

  it("sends nothing more to the vault while the transaction has no receipt", async () => {
    const { client, state, attempt } = setup();
    await attempt();
    state.clock = 9 * MINUTE;
    expect(await attempt()).toEqual({ outcome: "pending", hash: HASH, action: "emergencyExit" });
    expect(client.simulateContract).toHaveBeenCalledTimes(1);
    expect(client.writeContract).toHaveBeenCalledTimes(1);
  });

  it("reports the earlier transaction once it has a receipt, then goes on as usual", async () => {
    const { client, state, attempt } = setup();
    await attempt();
    state.receipt = "success";
    expect(await attempt()).toEqual({
      outcome: "sent",
      hash: HASH,
      reverted: false,
      action: "emergencyExit",
    });
    expect(client.writeContract).toHaveBeenCalledTimes(1);
    await attempt();
    expect(client.simulateContract).toHaveBeenCalledTimes(2);
  });

  it("stays pending when the node cannot be asked", async () => {
    const { state, attempt, client } = setup();
    await attempt();
    state.receipt = "down";
    expect(await attempt()).toMatchObject({ outcome: "pending" });
    expect(client.writeContract).toHaveBeenCalledTimes(1);
  });

  it("takes a transaction as lost after ten minutes, and tries the vault again", async () => {
    const { client, state, attempt } = setup();
    await attempt();
    state.clock = 10 * MINUTE;
    await attempt();
    expect(client.writeContract).toHaveBeenCalledTimes(2);
  });

  it("tells the earlier transaction under its own call, whichever call is asked for now", async () => {
    const { state, client, submitted } = setup();
    const chain = new ViemGuardianChain(config, () => state.clock, client as never);
    expect(
      await chain.attempt(market, { action: "guard", roundId: 7n }, (hash) => submitted.push(hash)),
    ).toEqual({
      outcome: "pending",
      hash: HASH,
      action: "guard",
    });
    expect(await chain.attempt(market, { action: "emergencyExit" }, () => {})).toEqual({
      outcome: "pending",
      hash: HASH,
      action: "guard",
    });
    state.receipt = "success";
    expect(await chain.attempt(market, { action: "emergencyExit" }, () => {})).toEqual({
      outcome: "sent",
      hash: HASH,
      reverted: false,
      action: "guard",
    });
  });

  it("gives the receipt as the result when it comes in time", async () => {
    const { client, attempt } = setup();
    client.waitForTransactionReceipt.mockResolvedValueOnce({ status: "reverted" } as never);
    expect(await attempt()).toEqual({
      outcome: "sent",
      hash: HASH,
      reverted: true,
      action: "emergencyExit",
    });
  });
});

describe("ViemGuardianChain.attempt, calls with arguments", () => {
  const calls: [Call, string, unknown[] | undefined][] = [
    [{ action: "guard", roundId: 7n }, "guard", [7n]],
    [{ action: "sellAfterTrigger", maxAsset: 5n, minOut: 0n }, "sellAfterTrigger", [5n, 0n]],
    [{ action: "windDownSell", maxAsset: 5n, minOut: 0n }, "windDownSell", [5n, 0n]],
    [{ action: "windDownClose", account: 9 }, "windDownClose", [9]],
    [{ action: "windDownWithdraw", account: 9, amount: 3n }, "windDownWithdraw", [9, 3n]],
    [{ action: "publicAlign" }, "publicAlign", undefined],
    [{ action: "repeatClose" }, "repeatClose", undefined],
    [{ action: "startWindDown" }, "startWindDown", undefined],
    [{ action: "windDownDistribute", onlyIfArrived: false }, "windDownDistribute", undefined],
  ];

  it.each(calls)("simulates and sends %o as %s", async (call, functionName, args) => {
    const { client } = setup();
    const chain = new ViemGuardianChain(config, () => 0, client as never);
    await chain.attempt(market, call, () => {});
    const request = client.writeContract.mock.calls[0]![0] as {
      functionName: string;
      args?: unknown[];
    };
    expect(request.functionName).toBe(functionName);
    expect(request.args).toEqual(args);
    expect(client.simulateContract).toHaveBeenCalledTimes(1);
  });

  it("sends windDownDistribute for arrivals only when it was asked to, and the simulation shares something", async () => {
    const { client } = setup();
    const chain = new ViemGuardianChain(config, () => 0, client as never);
    const call: Call = { action: "windDownDistribute", onlyIfArrived: true };

    client.simulateContract.mockResolvedValueOnce({ result: [0n, 0n] } as never);
    expect(await chain.attempt(market, call, () => {})).toEqual({
      outcome: "refused",
      reason: "NothingToDo",
    });
    expect(client.writeContract).not.toHaveBeenCalled();

    client.simulateContract.mockResolvedValueOnce({ result: [0n, 5n] } as never);
    expect(await chain.attempt(market, call, () => {})).toMatchObject({ outcome: "pending" });
    expect(client.writeContract).toHaveBeenCalledTimes(1);
  });
});

describe("ViemGuardianChain reads", () => {
  const ASSET = "0x1000000000000000000000000000000000000005";
  const reading = (answers: Record<string, unknown>) => {
    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (!(functionName in answers)) throw new Error(`unexpected ${functionName}`);
      return answers[functionName];
    });
    const chain = new ViemGuardianChain(config, () => 0, { readContract } as never);
    return { chain, readContract };
  };

  it("reads the base status and the Lighter account from the vault", async () => {
    const { chain, readContract } = reading({ baseStatus: 4, lighterAccount: 77 });
    expect(await chain.baseStatus(market)).toBe(4);
    expect(await chain.lighterAccount(market)).toBe(77);
    expect(readContract.mock.calls[0]![0]).toMatchObject({ address: market.vault });
  });

  it("reads the asset of the vault from the asset named in the terms, which it asks for once", async () => {
    const { chain, readContract } = reading({
      terms: { priceFeed: "0x1000000000000000000000000000000000000006", asset: ASSET },
      balanceOf: 5n,
    });
    expect(await chain.assetBalance(market)).toBe(5n);
    expect(await chain.assetBalance(market)).toBe(5n);
    const balanceCalls = readContract.mock.calls.filter(
      ([call]) => call.functionName === "balanceOf",
    );
    expect(balanceCalls[0]![0]).toMatchObject({ address: ASSET, args: [market.vault] });
    expect(readContract.mock.calls.filter(([call]) => call.functionName === "terms")).toHaveLength(
      1,
    );
  });
});

describe("ViemGuardianChain.checkChain", () => {
  const withChain = (getChainId: () => Promise<number>) =>
    new ViemGuardianChain(config, Date.now, { getChainId } as never);

  it("passes when the RPC serves the chain of CHAIN_ID", async () => {
    await expect(withChain(async () => 4663).checkChain()).resolves.toBeUndefined();
  });

  it("fails when the RPC serves another chain, naming both ids and no URL", async () => {
    await expect(withChain(async () => 1).checkChain()).rejects.toThrow(
      "CHAIN_ID is 4663, but the RPC serves chain 1",
    );
  });

  it("does not take an RPC that cannot be reached for a mismatch", async () => {
    await expect(
      withChain(async () => {
        throw new Error("down");
      }).checkChain(),
    ).resolves.toBeUndefined();
  });
});
