import type { Address } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aggregatorAbi } from "../src/abi.js";
import { Guardian } from "../src/guardian.js";
import type { Config } from "../src/config.js";
import { ViemGuardianChain } from "../src/viem-chain.js";
import { loadArtifact, startAnvil, type Anvil } from "./chain/anvil.js";
import { deployMarkets, FEED } from "./chain/market.js";

/** The second account of Anvil, funded on the fork. A public test key. */
const GUARDIAN_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const GUARDIAN: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

const standIn = loadArtifact("VaultSteps");
const token = loadArtifact("TokenStandIn");
const HOUR = 3600;

describe("Guardian on a fork of Robinhood Chain", () => {
  let chain: Anvil;
  let vault: Address;
  let asset: Address;
  let markets: Address;
  let price: bigint;
  const lines: string[] = [];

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
  const guardian = (dryRun = false) =>
    new Guardian(new ViemGuardianChain(config(dryRun)), (level, message) =>
      lines.push(`${level}: ${message}`),
    );
  const read = (functionName: string) =>
    chain.publicClient.readContract({
      address: vault,
      abi: standIn.abi,
      functionName,
    }) as Promise<bigint>;
  /** The last thing that was said about a call. */
  const said = (action: string) => lines.findLast((line) => line.includes(` ${action}:`));
  const nonce = () => chain.publicClient.getTransactionCount({ address: GUARDIAN });
  const now = async () => Number((await chain.publicClient.getBlock()).timestamp);
  /** The state of the vault: the price at 2x, the hour of the last report, and the status. */
  const setVault = async (anchor: bigint, reportedHour: number, status = 0) => {
    await chain.send(vault, standIn.abi, "set", [anchor, BigInt(reportedHour), status]);
  };

  beforeAll(async () => {
    chain = await startAnvil(8561);
    const [, answer] = await chain.publicClient.readContract({
      address: FEED,
      abi: aggregatorAbi,
      functionName: "latestRoundData",
    });
    price = answer;
    asset = await chain.deploy(token);
    vault = await chain.deploy(standIn, [FEED, asset]);

    markets = await deployMarkets(chain, vault, asset);
  });
  afterAll(() => chain?.stop());

  it("sends nothing while the price is below what the vault wants", async () => {
    // The price is at 2x: far below the trigger of 36%.
    await setVault(price, await now());
    const before = await nonce();
    await guardian().pass();
    expect(await nonce()).toBe(before);
    expect(await read("guardCalls")).toBe(0n);
    expect(said("guard")).toContain("refused: PriceBelowTrigger");
  });

  it("calls guard() with the round of 30 minutes ago, and not again", async () => {
    // The price is 50% above the price at 2x, and the operator is reporting.
    await setVault((price * 2n) / 3n, await now());
    await guardian().pass();
    expect(await read("guardCalls")).toBe(1n);
    expect(await read("exitCalls")).toBe(0n);
    expect(await read("lastRound")).toBeGreaterThan(0n);
    expect(lines.some((line) => line.startsWith("info: ETH guard: confirmed: 0x"))).toBe(true);

    const before = await nonce();
    await guardian().pass();
    expect(await nonce()).toBe(before);
    expect(await read("guardCalls")).toBe(1n);
  });

  it("calls emergencyExit() when the operator is silent and the price is 48% above", async () => {
    // 60% above the price at 2x, and no report for three hours.
    await setVault((price * 10n) / 16n, (await now()) - 3 * HOUR);
    await guardian().pass();
    expect(await read("exitCalls")).toBe(1n);
    expect(await read("guardCalls")).toBe(0n);
    expect(lines.some((line) => line.startsWith("info: ETH emergencyExit: confirmed: 0x"))).toBe(
      true,
    );
  });

  it("calls guard() without a round when the operator is silent but the price is 36% to 48% above", async () => {
    // 40% above the price at 2x, and no report for three hours.
    await setVault((price * 10n) / 14n, (await now()) - 3 * HOUR);
    await guardian().pass();
    expect(await read("guardCalls")).toBe(1n);
    expect(await read("exitCalls")).toBe(0n);
    expect(await read("lastRound")).toBe(0n);
  });

  it("only simulates in a dry run", async () => {
    await setVault((price * 10n) / 16n, (await now()) - 3 * HOUR);
    const before = await nonce();
    await guardian(true).pass();
    expect(await nonce()).toBe(before);
    expect(await read("exitCalls")).toBe(0n);
    expect(said("emergencyExit")).toContain("emergencyExit: would be accepted");
  });

  it("leaves a vault that is not running on its short alone", async () => {
    await setVault((price * 10n) / 16n, (await now()) - 3 * HOUR, 2);
    const before = await nonce();
    await guardian().pass();
    expect(await nonce()).toBe(before);
    expect(said("emergencyExit")).toContain("refused: StatusForbids");
  });
});
