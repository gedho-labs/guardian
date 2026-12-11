import { BaseError } from "viem";

/**
 * What is logged of an error: its name, and for errors of viem the short message, which says what
 * went wrong (no gas, a timeout) without the details. A URL is cut out in any case, because an RPC
 * URL can hold a key.
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const text = error instanceof BaseError ? `${error.name}: ${error.shortMessage}` : error.name;
  return text.replace(/\bhttps?:\/\/\S+/gi, "<url>");
}
