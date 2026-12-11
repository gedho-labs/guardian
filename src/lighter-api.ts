export interface LighterReader {
  /** USDG, 6 decimals, that the account may take out now. */
  availableBalance(account: number): Promise<bigint>;
}

/** The public API of Lighter, which needs no key. */
export class LighterApi implements LighterReader {
  constructor(
    private readonly baseUrl: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async availableBalance(account: number): Promise<bigint> {
    const url = `${this.baseUrl.replace(/\/+$/, "")}/account?by=index&value=${account}`;
    const response = await this.fetcher(url, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new LighterApiError(`status ${response.status}`);
    const body = (await response.json()) as { accounts?: { available_balance?: string }[] };
    const found = body.accounts?.[0];
    if (!found) throw new LighterApiError("no account in the answer");
    // A field that is zero can be left out of the answer.
    return parseUsdg(found.available_balance ?? "0");
  }
}

export class LighterApiError extends Error {
  override name = "LighterApiError";
}

/** "7374.5" is 7374500000. A negative balance is none. */
export function parseUsdg(text: string): bigint {
  const match = /^(-?)(\d+)(?:\.(\d{1,6}))?$/.exec(text);
  if (!match) throw new LighterApiError("balance is not a number");
  if (match[1] === "-") return 0n;
  return BigInt(match[2]!) * 10n ** 6n + BigInt((match[3] ?? "").padEnd(6, "0"));
}
