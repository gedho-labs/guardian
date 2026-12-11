import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  createPublicClient,
  createWalletClient,
  http,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { robinhood } from "viem/chains";

const FORK_URL = process.env.FORK_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
/** The first account of Anvil, funded on the fork. A public test key. */
export const DEPLOYER: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

export type Anvil = Awaited<ReturnType<typeof startAnvil>>;

/** A fork of Robinhood Chain on a local port, one block per transaction. */
export async function startAnvil(port: number) {
  const url = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(
    "anvil",
    ["--fork-url", FORK_URL, "--chain-id", "4663", "--port", String(port), "--silent"],
    { stdio: "ignore" },
  );
  const publicClient = createPublicClient({ chain: robinhood, transport: http(url) });
  const walletClient = createWalletClient({ chain: robinhood, transport: http(url) });
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      await publicClient.getBlockNumber();
      break;
    } catch {
      if (Date.now() > deadline || child.exitCode !== null) throw new Error("anvil did not start");
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  /** Sends a transaction of the deployer and waits for it. Fails when it reverts. */
  const send = async (to: Address, abi: Abi, functionName: string, args: unknown[] = []) => {
    const hash = await walletClient.writeContract({
      account: DEPLOYER,
      chain: null,
      address: to,
      abi,
      functionName,
      args,
      gas: 5_000_000n,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${functionName} reverted`);
    return receipt;
  };

  const deploy = async (contract: Artifact, args: unknown[] = []) => {
    const hash = await walletClient.deployContract({
      account: DEPLOYER,
      chain: null,
      abi: contract.abi,
      bytecode: contract.bytecode,
      args,
      gas: 5_000_000n,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (!receipt.contractAddress) throw new Error("no contract address");
    return receipt.contractAddress;
  };

  const stop = async () => {
    if (child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
  };

  return { url, publicClient, send, deploy, stop };
}

export interface Artifact {
  abi: Abi;
  bytecode: Hex;
}

/** A contract of `test/chain/src`, after `pnpm build:chain`. */
export function loadArtifact(name: string): Artifact {
  const path = new URL(`./out/${name}.sol/${name}.json`, import.meta.url);
  const json = JSON.parse(readFileSync(path, "utf8")) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}
