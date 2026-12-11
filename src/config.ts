/** A Lighter account of one vault, besides its main account. */
export interface ExtraAccount {
  vault: `0x${string}`;
  account: number;
}

export interface Config {
  rpcUrl: string;
  /** Id of the chain the RPC serves: 4663 is Robinhood Chain; a test network has its own. */
  chainId: number;
  /** Public API of Lighter, for the balance of an account in a wind-down. Needs no key. */
  lighterApiUrl: string;
  /** Lighter accounts of each vault besides its main one, closed and drained in a wind-down. */
  extraAccounts: ExtraAccount[];
  /** GedhoMarkets: the guardian watches every market on the list. */
  marketsAddress: `0x${string}`;
  /** Account that pays the gas. It holds no role: guard() and emergencyExit() are open to anyone. */
  privateKey: `0x${string}`;
  /** Pause between two passes over all markets, seconds. */
  intervalSeconds: number;
  /** Simulate only: say what would be sent, and send nothing. */
  dryRun: boolean;
}

const DEFAULT_RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
const DEFAULT_LIGHTER_API_URL = "https://api.rh.lighter.xyz/api/v1";

/**
 * Reads the settings. An empty variable counts as unset. Errors name the variable, never its value,
 * which may be a key.
 */
export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const value = (name: string) => (env[name] === "" ? undefined : env[name]);
  const bad: string[] = [];
  const read = <T>(name: string, parse: (text: string) => T | null, fallback?: T): T => {
    const text = value(name);
    if (text === undefined) {
      if (fallback === undefined) bad.push(name);
      return fallback as T;
    }
    const parsed = parse(text);
    if (parsed === null) bad.push(name);
    return parsed as T;
  };

  const config: Config = {
    rpcUrl: read("RPC_URL", (text) => (isHttpUrl(text) ? text : null), DEFAULT_RPC_URL),
    lighterApiUrl: read(
      "LIGHTER_API_URL",
      (text) => (isHttpUrl(text) ? text : null),
      DEFAULT_LIGHTER_API_URL,
    ),
    chainId: read(
      "CHAIN_ID",
      (text) => {
        const id = Number(text);
        return Number.isSafeInteger(id) && id > 0 ? id : null;
      },
      4663,
    ),
    marketsAddress: read("GEDHO_MARKETS_ADDRESS", (text) =>
      /^0x[0-9a-fA-F]{40}$/.test(text) ? (text as `0x${string}`) : null,
    ),
    privateKey: read("GUARDIAN_PRIVATE_KEY", (text) =>
      /^0x[0-9a-fA-F]{64}$/.test(text) ? (text as `0x${string}`) : null,
    ),
    intervalSeconds: read(
      "GUARDIAN_INTERVAL_SECONDS",
      (text) => {
        const seconds = Number(text);
        return Number.isInteger(seconds) && seconds >= 2 && seconds <= 60 ? seconds : null;
      },
      10,
    ),
    extraAccounts: read("GUARDIAN_EXTRA_ACCOUNTS", parseExtraAccounts, []),
    dryRun: read(
      "GUARDIAN_DRY_RUN",
      (text) => (text === "1" ? true : text === "0" ? false : null),
      false,
    ),
  };
  if (bad.length > 0) throw new Error(`Invalid environment variables: ${bad.join(", ")}`);
  return config;
}

function isHttpUrl(text: string): boolean {
  return URL.canParse(text) && /^https?:$/.test(new URL(text).protocol);
}

/** "0xVault:7,0xVault:12": the vault is named so that its account is not used through another. */
function parseExtraAccounts(text: string): ExtraAccount[] | null {
  const accounts: ExtraAccount[] = [];
  for (const part of text.split(",")) {
    const match = /^(0x[0-9a-fA-F]{40}):(\d+)$/.exec(part.trim());
    if (!match) return null;
    const account = Number(match[2]);
    if (!Number.isSafeInteger(account) || account <= 0 || account >= 2 ** 48) return null;
    accounts.push({ vault: match[1] as `0x${string}`, account });
  }
  return accounts;
}
