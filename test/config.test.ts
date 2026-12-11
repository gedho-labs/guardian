import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config.js";

const KEY = `0x${"ab".repeat(32)}`;
const MARKETS = "0x1000000000000000000000000000000000000009";
const OTHER = "0x2000000000000000000000000000000000000002";
const base = { GEDHO_MARKETS_ADDRESS: MARKETS, GUARDIAN_PRIVATE_KEY: KEY };

describe("readConfig", () => {
  it("needs the list of markets and the key, and defaults the rest", () => {
    expect(readConfig(base)).toEqual({
      rpcUrl: "https://rpc.mainnet.chain.robinhood.com",
      lighterApiUrl: "https://api.rh.lighter.xyz/api/v1",
      chainId: 4663,
      extraAccounts: [],
      marketsAddress: MARKETS,
      privateKey: KEY,
      intervalSeconds: 10,
      dryRun: false,
    });
  });

  it("counts an empty variable as unset", () => {
    expect(
      readConfig({ ...base, RPC_URL: "", GUARDIAN_INTERVAL_SECONDS: "" }).intervalSeconds,
    ).toBe(10);
  });

  it("reads every setting", () => {
    expect(
      readConfig({
        ...base,
        RPC_URL: "http://127.0.0.1:8545",
        LIGHTER_API_URL: "http://127.0.0.1:8080/api/v1",
        CHAIN_ID: "46630",
        GUARDIAN_INTERVAL_SECONDS: "3",
        GUARDIAN_DRY_RUN: "1",
        GUARDIAN_EXTRA_ACCOUNTS: `${MARKETS}:7, ${OTHER}:12`,
      }),
    ).toMatchObject({
      rpcUrl: "http://127.0.0.1:8545",
      lighterApiUrl: "http://127.0.0.1:8080/api/v1",
      chainId: 46630,
      intervalSeconds: 3,
      extraAccounts: [
        { vault: MARKETS, account: 7 },
        { vault: OTHER, account: 12 },
      ],
      dryRun: true,
    });
  });

  it("names every missing variable", () => {
    expect(() => readConfig({})).toThrow(
      "Invalid environment variables: GEDHO_MARKETS_ADDRESS, GUARDIAN_PRIVATE_KEY",
    );
  });

  it.each([
    ["RPC_URL", "ftp://secret-key.test"],
    ["LIGHTER_API_URL", "secret-key"],
    ["CHAIN_ID", "0"],
    ["CHAIN_ID", "secret-key"],
    ["GEDHO_MARKETS_ADDRESS", "secret-key"],
    ["GUARDIAN_PRIVATE_KEY", `0x${"cd".repeat(31)}`],
    ["GUARDIAN_INTERVAL_SECONDS", "1"],
    ["GUARDIAN_INTERVAL_SECONDS", "61"],
    ["GUARDIAN_DRY_RUN", "yes"],
    ["GUARDIAN_EXTRA_ACCOUNTS", "7"],
    ["GUARDIAN_EXTRA_ACCOUNTS", `${MARKETS}:secret-key`],
    ["GUARDIAN_EXTRA_ACCOUNTS", `${MARKETS}:0`],
    ["GUARDIAN_EXTRA_ACCOUNTS", `${MARKETS}:7,`],
    ["GUARDIAN_EXTRA_ACCOUNTS", "0x1234:7"],
  ])("rejects %s=%s without printing the value", (name, value) => {
    expect(() => readConfig({ ...base, [name]: value })).toThrow(
      new RegExp(`^Invalid environment variables: ${name}$`),
    );
  });
});
