import type { Address } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aggregatorAbi } from "../src/abi.js";
import type { Config, ExtraAccount } from "../src/config.js";
import { Guardian } from "../src/guardian.js";
import type { LighterReader } from "../src/lighter-api.js";
import { ViemGuardianChain } from "../src/viem-chain.js";
import { loadArtifact, startAnvil, type Anvil } from "./chain/anvil.js";
import { deployMarkets, FEED } from "./chain/market.js";

/** The second account of Anvil, funded on the fork. A public test key. */
const GUARDIAN_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const GUARDIAN: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

const vaultSteps = loadArtifact("VaultSteps");
const token = loadArtifact("TokenStandIn");
const MINUTE = 60;
const DAY = 86_400;
const NORMAL = 0;
const EMERGENCY = 2;
const WIND_DOWN = 4;

describe("Guardian after the protections, and in the wind-down, on a fork of Robinhood Chain", () => {
  let chain: Anvil;
  let vault: Address;
  let asset: Address;
  let markets: Address;
  let lines: string[];

  const config = (dryRun = false): Config => ({
    rpcUrl: chain.url,
    lighterApiUrl: "http://127.0.0.1:1",
    chainId: 4663,
    extraAccounts: [],
    marketsAddress: markets,
    privateKey: GUARDIAN_KEY,
    intervalSeconds: 10,
    dryRun,
  });
  /** What Lighter has for the account: its balance is gone once the vault has asked for it. */
  const lighter: LighterReader = {
    availableBalance: async (account) =>
      account === 1 && (await read("withdrawn")) === 0n ? 5_000_000n : 0n,
  };
  const guardian = (options: { dryRun?: boolean; extraAccounts?: ExtraAccount[] } = {}) =>
    new Guardian(
      new ViemGuardianChain(config(options.dryRun)),
      (level, message) => lines.push(`${level}: ${message}`),
      { lighter, extraAccounts: options.extraAccounts },
    );
  const read = (functionName: string, args: unknown[] = []) =>
    chain.publicClient.readContract({
      address: vault,
      abi: vaultSteps.abi,
      functionName,
      args,
    }) as Promise<bigint>;
  const assetOfVault = () =>
    chain.publicClient.readContract({
      address: asset,
      abi: token.abi,
      functionName: "balanceOf",
      args: [vault],
    }) as Promise<bigint>;
  const nonce = () => chain.publicClient.getTransactionCount({ address: GUARDIAN });
  const now = async () => Number((await chain.publicClient.getBlock()).timestamp);
  const said = (action: string) => lines.findLast((line) => line.includes(` ${action}:`));

  /**
   * The vault before a test: its status, the hour of its last report, the short, the asset it holds,
   * and how it was left. The price is at 2x, so no protection is due.
   */
  const setVault = async (
    state: {
      status?: number;
      reportedAgo?: number;
      shortSize?: bigint;
      asset?: bigint;
      heldAgo?: number;
      lighterStopped?: boolean;
      saleLimit?: bigint;
    } = {},
  ) => {
    const [, answer] = await chain.publicClient.readContract({
      address: FEED,
      abi: aggregatorAbi,
      functionName: "latestRoundData",
    });
    const time = await now();
    await chain.send(vault, vaultSteps.abi, "set", [
      answer,
      BigInt(time - (state.reportedAgo ?? 0)),
      state.status ?? NORMAL,
    ]);
    await chain.send(vault, vaultSteps.abi, "setSteps", [
      state.shortSize ?? 0n,
      state.heldAgo === undefined ? 0n : BigInt(time - state.heldAgo),
      state.lighterStopped ?? false,
      state.saleLimit ?? 2n ** 255n,
    ]);
    await chain.send(asset, token.abi, "set", [vault, state.asset ?? 0n]);
    lines = [];
  };

  beforeAll(async () => {
    chain = await startAnvil(8562);
    asset = await chain.deploy(token);
    vault = await chain.deploy(vaultSteps, [FEED, asset]);
    markets = await deployMarkets(chain, vault, asset);
  });
  afterAll(() => chain?.stop());

  describe("repairing and closing again", () => {
    it("repairs the short that is larger than the asset only after half an hour", async () => {
      await setVault({ shortSize: 10n, asset: 3n, heldAgo: 29 * MINUTE });
      const before = await nonce();
      await guardian().pass();
      expect(await nonce()).toBe(before);
      expect(await read("alignCalls")).toBe(0n);
      expect(said("publicAlign")).toContain("refused: NothingToDo");

      await setVault({ shortSize: 10n, asset: 3n, heldAgo: 31 * MINUTE });
      await guardian().pass();
      expect(await read("alignCalls")).toBe(1n);
      expect(said("publicAlign")).toContain("confirmed: 0x");
    });

    it("closes again in an emergency while there is a short, and not without one", async () => {
      await setVault({ status: EMERGENCY, shortSize: 0n });
      const before = await nonce();
      await guardian().pass();
      expect(await nonce()).toBe(before);

      await setVault({ status: EMERGENCY, shortSize: 5n });
      await guardian().pass();
      expect(await read("repeatCalls")).toBe(1n);
    });
  });

  describe("selling the asset after a trigger", () => {
    it("sells all of it in an emergency, and nothing while no protection is on", async () => {
      await setVault({ asset: 10n });
      const before = await nonce();
      await guardian().pass();
      expect(await nonce()).toBe(before);
      expect(await assetOfVault()).toBe(10n);

      await setVault({ status: EMERGENCY, asset: 10n });
      await guardian().pass();
      expect(await read("soldAfterTrigger")).toBe(10n);
      expect(await assetOfVault()).toBe(0n);
    });

    it("sells in halves when the price limit refuses the whole", async () => {
      await setVault({ status: EMERGENCY, asset: 10n, saleLimit: 4n });
      await guardian().pass();
      // 10 and 5 are refused; 2 goes through, and the next pass sells 4.
      expect(await read("soldAfterTrigger")).toBe(2n);
      await guardian().pass();
      expect(await read("soldAfterTrigger")).toBe(6n);
    });
  });

  describe("the wind-down", () => {
    it("starts only after 14 days without a report", async () => {
      await setVault({ reportedAgo: 13 * DAY });
      const before = await nonce();
      await guardian().pass();
      expect(await nonce()).toBe(before);
      expect(said("startWindDown")).toContain("refused: WindDownNotAllowed");

      await setVault({ reportedAgo: 15 * DAY });
      await guardian().pass();
      expect(Number(await read("status"))).toBe(WIND_DOWN);
      expect(await read("windDownCalls")).toBe(1n);
    });

    it("starts when Lighter has stopped, and then only sells and shares", async () => {
      await setVault({ lighterStopped: true, asset: 7n });
      await guardian().pass();
      expect(Number(await read("status"))).toBe(WIND_DOWN);

      await guardian().pass();
      // Lighter takes no command: no close, no withdrawal. The asset is sold.
      expect(await read("closeCalls")).toBe(0n);
      expect(await read("withdrawCalls")).toBe(0n);
      expect(await read("soldInWindDown")).toBe(7n);
      expect(said("windDownClose")).toContain("refused: LighterStopped");
    });

    it("runs from the start to the distribution with the RPC, and the Lighter API for the amount to withdraw, and then rests", async () => {
      await setVault({ reportedAgo: 15 * DAY, asset: 10n });
      const instance = guardian({ extraAccounts: [{ vault, account: 9 }] });

      await instance.pass();
      expect(Number(await read("status"))).toBe(WIND_DOWN);

      await instance.pass();
      expect(await read("closedAccount", [1])).toBe(1n);
      expect(await read("closedAccount", [9])).toBe(1n);
      expect(await read("withdrawn")).toBe(5_000_000n);
      expect(await read("soldInWindDown")).toBe(10n);
      expect(await read("shared")).toBe(5_000_000n);
      expect(await assetOfVault()).toBe(0n);

      const before = await nonce();
      await instance.pass();
      expect(await nonce()).toBe(before);
    });

    it("sends nothing in a dry run", async () => {
      await setVault({ status: WIND_DOWN, asset: 10n });
      const before = await nonce();
      await guardian({ dryRun: true }).pass();
      expect(await nonce()).toBe(before);
      expect(said("windDownClose")).toContain("would be accepted");
      expect(said("windDownSell")).toContain("would be accepted");
    });

    it("starts without a price while Chainlink is down, but cannot sell then", async () => {
      const code = await chain.publicClient.getCode({ address: FEED });
      // The feed reverts, as when it is gone.
      await chain.publicClient.request({
        method: "anvil_setCode" as never,
        params: [FEED, "0x60006000fd"] as never,
      });
      try {
        await setVaultWithoutFeed({ reportedAgo: 15 * DAY, asset: 4n });
        await guardian().pass();
        expect(Number(await read("status"))).toBe(WIND_DOWN);

        const before = await read("soldInWindDown");
        await guardian().pass();
        // The sale needs a price: the vault refuses it, and the guardian sends nothing for it.
        expect(await read("soldInWindDown")).toBe(before);
        expect(await assetOfVault()).toBe(4n);
        expect(said("windDownSell")).toContain("refused: PriceStale");
      } finally {
        await chain.publicClient.request({
          method: "anvil_setCode" as never,
          params: [FEED, code] as never,
        });
      }

      // With the feed back, the sale goes through.
      await guardian().pass();
      expect(await read("soldInWindDown")).toBe(4n);
    });
  });

  /** `setVault` reads the price of the feed, which is gone in the test that calls this. */
  async function setVaultWithoutFeed(state: { reportedAgo: number; asset: bigint }) {
    const time = await now();
    await chain.send(vault, vaultSteps.abi, "set", [1n, BigInt(time - state.reportedAgo), NORMAL]);
    await chain.send(vault, vaultSteps.abi, "setSteps", [0n, 0n, false, 2n ** 255n]);
    await chain.send(asset, token.abi, "set", [vault, state.asset]);
    lines = [];
  }
});
