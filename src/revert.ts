import { BaseError, ContractFunctionRevertedError } from "viem";

/**
 * The name of the error the contract reverted with. Null when there is no revert data, which is how
 * a failing node (an internal error, an overload) looks too: that is not a refusal of the contract.
 */
export function revertName(error: unknown): string | null {
  if (!(error instanceof BaseError)) return null;
  const reverted = error.walk((cause) => cause instanceof ContractFunctionRevertedError);
  if (!(reverted instanceof ContractFunctionRevertedError)) return null;
  const name = reverted.data?.errorName;
  if (name === "Error" || name === "Panic") return reverted.reason ?? name;
  if (name) return name;
  if (reverted.signature) return `unknown error ${reverted.signature}`;
  return null;
}
