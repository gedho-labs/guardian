import { describe, expect, it, vi } from "vitest";
import { LighterApi, parseUsdg } from "../src/lighter-api.js";

const answer = (body: unknown, status = 200) =>
  vi.fn<(url: string, init?: unknown) => Promise<Response>>(
    async () => new Response(JSON.stringify(body), { status }),
  );
const api = (fetcher: ReturnType<typeof answer>) =>
  new LighterApi("https://lighter.test/api/v1/", fetcher as never);

describe("LighterApi.availableBalance", () => {
  it("asks for the account by its index, and gives USDG with 6 decimals", async () => {
    const fetcher = answer({ accounts: [{ available_balance: "7374.250000" }] });
    expect(await api(fetcher).availableBalance(23)).toBe(7_374_250_000n);
    expect(fetcher.mock.calls[0]![0]).toBe("https://lighter.test/api/v1/account?by=index&value=23");
  });

  it("takes a balance that was left out of the answer as zero", async () => {
    expect(await api(answer({ accounts: [{}] })).availableBalance(1)).toBe(0n);
  });

  it("fails on an answer that is not an account, or not a success", async () => {
    await expect(api(answer({ accounts: [] })).availableBalance(1)).rejects.toThrow("no account");
    await expect(api(answer({}, 500)).availableBalance(1)).rejects.toThrow("status 500");
    await expect(
      api(answer({ accounts: [{ available_balance: "lots" }] })).availableBalance(1),
    ).rejects.toThrow("not a number");
  });
});

describe("parseUsdg", () => {
  it.each([
    ["0", 0n],
    ["1", 1_000_000n],
    ["0.000001", 1n],
    ["12.5", 12_500_000n],
    ["-3.2", 0n],
  ])("reads %s", (text, value) => expect(parseUsdg(text)).toBe(value));

  it.each(["", "1.", ".5", "1.0000001", "1e3", "NaN"])("refuses %j", (text) =>
    expect(() => parseUsdg(text)).toThrow("not a number"),
  );
});
