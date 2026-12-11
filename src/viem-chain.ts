import {
  createWalletClient,
  defineChain,
  getAddress,
  http,
  publicActions,
  type Account,
  type Chain,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { robinhood } from "viem/chains";
import { aggregatorAbi, erc20Abi, gedhoMarketAbi, gedhoMarketsAbi, gedhoVaultAbi } from "./abi.js";
import type { Config } from "./config.js";
import type { Action, Attempt, Call, GuardedMarket, GuardianChain } from "./guardian.js";
import { revertName } from "./revert.js";
import { roundAt, type Feed } from "./rounds.js";

const RECEIPT_TIMEOUT_MS = 60_000;
/** A transaction without a receipt this long is taken as lost, and the vault is tried again. */
const PENDING_MS = 10 * 60_000;
const ROBINHOOD_CHAIN_ID = 4663;
/** How long the list of markets is kept; a market that is added shows up within a minute. */
const MARKETS_TTL_MS = 60_000;
/** The vault wants the round that was the price this long before the call. */
const SUSTAINED_SECONDS = 30 * 60;

function chainOf(config: Config): Chain {
  if (config.chainId === ROBINHOOD_CHAIN_ID) return robinhood;
  return defineChain({
    id: config.chainId,
    name: `Chain ${config.chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrl] } },
  });
}

function makeClient(config: Config, chain: Chain, account: Account) {
  return createWalletClient({
    account,
    chain,
    transport: http(config.rpcUrl, { timeout: 10_000, retryCount: 1 }),
  }).extend(publicActions);
}

export type GuardianClient = ReturnType<typeof makeClient>;

/** Reads the chain and sends the calls of one account. */
export class ViemGuardianChain implements GuardianChain {
  private readonly account: Account;
  private readonly chain: Chain;
  private readonly client: GuardianClient;
  /** The transaction sent to a vault that has no receipt yet. */
  private readonly pending = new Map<string, { hash: `0x${string}`; at: number; action: Action }>();
  private listed: { at: number; markets: GuardedMarket[] } | null = null;
  private readonly terms = new Map<
    string,
    Promise<{ priceFeed: `0x${string}`; asset: `0x${string}` }>
  >();

  constructor(
    private readonly config: Config,
    private readonly now: () => number = Date.now,
    /** For tests. */
    client?: GuardianClient,
  ) {
    this.account = privateKeyToAccount(config.privateKey);
    this.chain = chainOf(config);
    this.client = client ?? makeClient(config, this.chain, this.account);
  }

  async markets(): Promise<GuardedMarket[]> {
    if (this.listed && this.now() - this.listed.at < MARKETS_TTL_MS) return this.listed.markets;
    const list = { address: this.config.marketsAddress, abi: gedhoMarketsAbi } as const;
    const count = await this.client.readContract({ ...list, functionName: "count" });
    const markets: GuardedMarket[] = [];
    for (let id = 1n; id <= count; id++) {
      const [set] = await this.client.readContract({ ...list, functionName: "get", args: [id] });
      const label = await this.client.readContract({
        ...list,
        functionName: "labelOf",
        args: [id],
      });
      markets.push({
        id,
        label,
        vault: getAddress(set.vault),
        market: getAddress(set.market),
      });
    }
    this.listed = { at: this.now(), markets };
    return markets;
  }

  async attempt(
    market: GuardedMarket,
    call: Call,
    onSubmitted: (hash: `0x${string}`) => void,
  ): Promise<Attempt> {
    const waiting = await this.settle(market);
    if (waiting) return waiting;
    const request = this.requestOf(market, call);
    let gas: bigint;
    try {
      const simulation = await this.client.simulateContract(request);
      if (call.action === "windDownDistribute" && call.onlyIfArrived) {
        const [usdg, asset] = simulation.result as unknown as readonly [bigint, bigint];
        if (usdg === 0n && asset === 0n) return { outcome: "refused", reason: "NothingToDo" };
      }
      gas = await this.client.estimateContractGas(request);
    } catch (error) {
      const reason = revertName(error);
      if (reason === null) throw error;
      return { outcome: "refused", reason };
    }
    if (this.config.dryRun) return { outcome: "allowed" };
    // The call runs a trade and an order, so the estimate of the simulation gets room.
    const limit = gas + gas / 4n;
    const hash = await this.client.writeContract({ ...request, chain: this.chain, gas: limit });
    // From here the vault is not tried again until the transaction has a receipt, or is lost.
    this.pending.set(market.vault, { hash, at: this.now(), action: call.action });
    onSubmitted(hash);
    return (
      (await this.receiptOf(market, hash, call.action, true)) ?? {
        outcome: "pending",
        hash,
        action: call.action,
      }
    );
  }

  private requestOf(market: GuardedMarket, call: Call) {
    const base = { address: market.vault, abi: gedhoVaultAbi, account: this.account } as const;
    switch (call.action) {
      case "guard":
        return { ...base, functionName: "guard", args: [call.roundId] } as const;
      case "sellAfterTrigger":
      case "windDownSell":
        return { ...base, functionName: call.action, args: [call.maxAsset, call.minOut] } as const;
      case "windDownClose":
        return { ...base, functionName: "windDownClose", args: [call.account] } as const;
      case "windDownWithdraw":
        return {
          ...base,
          functionName: "windDownWithdraw",
          args: [call.account, call.amount],
        } as const;
      case "emergencyExit":
      case "publicAlign":
      case "repeatClose":
      case "startWindDown":
      case "windDownDistribute":
        return { ...base, functionName: call.action } as const;
    }
  }

  /** The earlier transaction to this vault: its result when it has a receipt, `pending` while not. */
  private async settle(market: GuardedMarket): Promise<Attempt | null> {
    const earlier = this.pending.get(market.vault);
    if (!earlier) return null;
    const done = await this.receiptOf(market, earlier.hash, earlier.action, false);
    if (done) return done;
    if (this.now() - earlier.at < PENDING_MS)
      return { outcome: "pending", hash: earlier.hash, action: earlier.action };
    this.pending.delete(market.vault);
    return null;
  }

  /** Null when there is no receipt yet, or the node cannot be asked. */
  private async receiptOf(
    market: GuardedMarket,
    hash: `0x${string}`,
    action: Action,
    wait: boolean,
  ): Promise<Attempt | null> {
    try {
      const receipt = wait
        ? await this.client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS })
        : await this.client.getTransactionReceipt({ hash });
      this.pending.delete(market.vault);
      return { outcome: "sent", hash, reverted: receipt.status !== "success", action };
    } catch {
      return null;
    }
  }

  baseStatus(market: GuardedMarket): Promise<number> {
    return this.client.readContract({
      address: market.vault,
      abi: gedhoVaultAbi,
      functionName: "baseStatus",
    });
  }

  lighterAccount(market: GuardedMarket): Promise<number> {
    return this.client.readContract({
      address: market.vault,
      abi: gedhoVaultAbi,
      functionName: "lighterAccount",
    });
  }

  async assetBalance(market: GuardedMarket): Promise<bigint> {
    const { asset } = await this.termsOf(market);
    return this.client.readContract({
      address: asset,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [market.vault],
    });
  }

  async roundThirtyMinutesAgo(market: GuardedMarket): Promise<bigint | null> {
    const { priceFeed: feed } = await this.termsOf(market);
    const block = await this.client.getBlock();
    const read: Feed = {
      latest: async () => {
        const [roundId, answer, , updatedAt] = await this.client.readContract({
          address: feed,
          abi: aggregatorAbi,
          functionName: "latestRoundData",
        });
        return { roundId, answer, updatedAt: Number(updatedAt) };
      },
      round: async (id) => {
        try {
          const [roundId, answer, , updatedAt] = await this.client.readContract({
            address: feed,
            abi: aggregatorAbi,
            functionName: "getRoundData",
            args: [id],
          });
          return { roundId, answer, updatedAt: Number(updatedAt) };
        } catch (error) {
          // A round that does not exist is the contract refusing; any other failure is the node.
          if (revertName(error) === null) throw error;
          return null;
        }
      },
    };
    return roundAt(read, Number(block.timestamp) - SUSTAINED_SECONDS);
  }

  /**
   * Fails when the RPC serves another chain than `CHAIN_ID`, which would only show when a call is
   * sent. An RPC that cannot be reached now is not a mismatch: the passes say so.
   */
  async checkChain(): Promise<void> {
    let served: number;
    try {
      served = await this.client.getChainId();
    } catch {
      return;
    }
    if (served !== this.config.chainId) {
      throw new Error(`CHAIN_ID is ${this.config.chainId}, but the RPC serves chain ${served}`);
    }
  }

  balance(): Promise<bigint> {
    return this.client.getBalance({ address: this.account.address });
  }

  /** The terms of a market never change, so they are read once. A failed read is not kept. */
  private termsOf(market: GuardedMarket) {
    const cached = this.terms.get(market.market);
    if (cached) return cached;
    const read = this.client
      .readContract({ address: market.market, abi: gedhoMarketAbi, functionName: "terms" })
      .then(({ priceFeed, asset }) => ({ priceFeed, asset }));
    this.terms.set(market.market, read);
    read.catch(() => this.terms.delete(market.market));
    return read;
  }
}
