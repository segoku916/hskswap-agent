import { createPublicClient, http } from "viem";
import { loadConfig } from "./config.js";
import { readPoolState } from "./pool.js";
import { SmaCrossover } from "./strategy.js";
import { buildSwapPlan, executeSwap, quotePlan } from "./executor.js";

/**
 * HSKSwap moving-average agent — main loop.
 *
 * Each poll: read the pool's state and spot price from HSK testnet, feed the
 * price to the SMA-crossover strategy, and log the decision. On a BUY/SELL
 * signal the swap is built, quoted and simulated. It is only SENT when the
 * process is started with --execute and PRIVATE_KEY is set; the default is
 * dry-run (log-only).
 *
 * Usage:
 *   node dist/agent.js [--execute] [--iterations N] [--interval MS]
 */

interface CliOptions {
  execute: boolean;
  iterations: number; // 0 = run forever
  intervalMs?: number;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { execute: false, iterations: 0 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--execute") {
      opts.execute = true;
    } else if (arg === "--iterations") {
      const v = argv[++i];
      if (v === undefined) throw new Error("--iterations requires a value");
      opts.iterations = Number.parseInt(v, 10);
    } else if (arg === "--interval") {
      const v = argv[++i];
      if (v === undefined) throw new Error("--interval requires a value");
      opts.intervalMs = Number.parseInt(v, 10);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function ts(): string {
  return new Date().toISOString();
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  if (opts.intervalMs !== undefined) cfg.pollIntervalMs = opts.intervalMs;
  if (opts.execute && !cfg.privateKey) {
    throw new Error("--execute requires PRIVATE_KEY in the environment");
  }

  const client = createPublicClient({ transport: http(cfg.rpcUrl) });
  const chainId = await client.getChainId();
  if (chainId !== cfg.chainId) {
    throw new Error(`RPC chain id ${chainId} != configured ${cfg.chainId}`);
  }

  const strategy = new SmaCrossover(cfg.shortWindow, cfg.longWindow);
  console.log(
    `[${ts()}] agent starting | chain=${chainId} pool=${cfg.poolAddress} router=${cfg.routerAddress} ` +
      `mode=${opts.execute ? "EXECUTE" : "dry-run"} windows=${cfg.shortWindow}/${cfg.longWindow} poll=${cfg.pollIntervalMs}ms`,
  );

  let iteration = 0;
  for (;;) {
    iteration++;
    try {
      const state = await readPoolState(client, cfg);
      const decision = strategy.push(state.tradePriceInQuote);
      const shortTxt = decision.shortSma === null ? "n/a" : decision.shortSma.toFixed(8);
      const longTxt = decision.longSma === null ? "n/a" : decision.longSma.toFixed(8);
      console.log(
        `[${ts()}] block=${state.blockNumber} pair=${state.symbol1}/${state.symbol0} ` +
          `price=${state.tradePriceInQuote.toFixed(8)} ${state.symbol0} tick=${state.tick} ` +
          `liquidity=${state.liquidity.toString()} sma${cfg.shortWindow}=${shortTxt} sma${cfg.longWindow}=${longTxt} ` +
          `decision=${decision.signal} (${decision.reason})`,
      );

      if (decision.signal !== "HOLD") {
        const plan = await quotePlan(client, cfg, buildSwapPlan(cfg, state, decision.signal));
        console.log(
          `[${ts()}] signal=${decision.signal} plan: swap ${plan.amountInHuman} -> token ${plan.tokenOut} ` +
            `expectedOut=${plan.expectedOut?.toString() ?? "n/a"} minOut=${plan.amountOutMinimum.toString()}`,
        );
        const result = await executeSwap(client, cfg, plan, opts.execute);
        console.log(
          `[${ts()}] executor[${result.mode}]: simulation ${result.simulationOk ? "OK" : "FAILED"} — ${result.simulationDetail}` +
            (result.txHash ? ` | tx=${result.txHash}` : " | no transaction sent"),
        );
      }
    } catch (err) {
      console.error(`[${ts()}] poll error: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (opts.iterations > 0 && iteration >= opts.iterations) break;
    await new Promise((resolve) => setTimeout(resolve, cfg.pollIntervalMs));
  }
  console.log(`[${ts()}] agent stopped after ${iteration} iteration(s)`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
