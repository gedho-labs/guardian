import { setTimeout as sleep } from "node:timers/promises";
import { describeError } from "./errors.js";
import { readConfig } from "./config.js";
import { Guardian, type Log } from "./guardian.js";
import { LighterApi } from "./lighter-api.js";
import { ViemGuardianChain } from "./viem-chain.js";

const log: Log = (level, message) => {
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${message}`;
  if (level === "warn") console.warn(line);
  else console.log(line);
};

const config = readConfig();
const chain = new ViemGuardianChain(config);
await chain.checkChain();
const guardian = new Guardian(chain, log, {
  lighter: new LighterApi(config.lighterApiUrl),
  extraAccounts: config.extraAccounts,
});

const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stop.abort());

log(
  "info",
  `Watching every ${config.intervalSeconds} seconds${config.dryRun ? " (dry run: nothing is sent)" : ""}`,
);
// A failed pass is logged by the name of its error, and the next one runs: the guardian never stops
// because the chain is down for a while. A pass that is running when the signal comes finishes first.
while (!stop.signal.aborted) {
  try {
    await guardian.pass();
  } catch (error) {
    log("warn", `Pass failed: ${describeError(error)}`);
  }
  await sleep(config.intervalSeconds * 1000, undefined, { signal: stop.signal }).catch(() => {});
}
