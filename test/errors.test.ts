import {
  BaseError,
  HttpRequestError,
  InsufficientFundsError,
  TimeoutError,
  TransactionExecutionError,
} from "viem";
import { describe, expect, it } from "vitest";
import { describeError } from "../src/errors.js";

const URL_WITH_KEY = "https://rpc.example/secret-key-123";

describe("describeError", () => {
  it("says what went wrong for errors of viem, without the URL or the details", () => {
    const http = new HttpRequestError({ url: URL_WITH_KEY, body: {}, details: "secret-key-123" });
    expect(describeError(http)).toBe("HttpRequestError: HTTP request failed.");
    expect(describeError(new TimeoutError({ url: URL_WITH_KEY, body: {} }))).toBe(
      "TimeoutError: The request took too long to respond.",
    );
    const noGas = new TransactionExecutionError(
      new InsufficientFundsError({ cause: new BaseError("x") }),
      {} as never,
    );
    expect(describeError(noGas)).toContain("exceeds the balance of the account");
  });

  it("cuts out a URL that a message holds", () => {
    expect(describeError(new BaseError(`failed at ${URL_WITH_KEY} today`))).toBe(
      "BaseError: failed at <url> today",
    );
  });

  it("gives only the name of other errors", () => {
    expect(describeError(new TypeError(`fetch ${URL_WITH_KEY} failed`))).toBe("TypeError");
    expect(describeError("text")).toBe("unknown error");
  });
});
