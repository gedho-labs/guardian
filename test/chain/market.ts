import { encodeFunctionResult, toFunctionSelector, type Address } from "viem";
import { gedhoMarketAbi, gedhoMarketsAbi } from "../../src/abi.js";
import { loadArtifact, type Anvil } from "./anvil.js";

/** The ETH/USD feed of Chainlink on Robinhood Chain. */
export const FEED: Address = "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9";

const canned = loadArtifact("Canned");
const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * A list of markets with one market, whose vault, asset and price feed are the ones given. The
 * contracts of Gedho are not installed on the fork, so the list answers with canned bytes.
 */
export async function deployMarkets(chain: Anvil, vault: Address, asset: Address) {
  const market = await chain.deploy(canned);
  const markets = await chain.deploy(canned);
  const can = (to: Address, signature: string, answer: `0x${string}`) =>
    chain.send(to, canned.abi, "can", [toFunctionSelector(signature), answer]);
  await can(
    markets,
    "count()",
    encodeFunctionResult({ abi: gedhoMarketsAbi, functionName: "count", result: 1n }),
  );
  await can(
    markets,
    "labelOf(uint256)",
    encodeFunctionResult({ abi: gedhoMarketsAbi, functionName: "labelOf", result: "ETH" }),
  );
  await can(
    markets,
    "get(uint256)",
    encodeFunctionResult({
      abi: gedhoMarketsAbi,
      functionName: "get",
      result: [
        {
          market,
          vault,
          queue: ZERO,
          series: ZERO,
          oracle: ZERO,
          codec: ZERO,
          zap: ZERO,
        },
        false,
      ],
    }),
  );
  const terms = Object.fromEntries(
    gedhoMarketAbi
      .find((item) => item.name === "terms")!
      .outputs[0]!.components.map(({ name, type }) => [
        name,
        type === "string" ? "ETH" : type === "address" ? ZERO : type.startsWith("uint") ? 0n : 0,
      ]),
  );
  await can(
    market,
    "terms()",
    encodeFunctionResult({
      abi: gedhoMarketAbi,
      functionName: "terms",
      result: { ...terms, priceFeed: FEED, asset } as never,
    }),
  );
  return markets;
}
