import { formatUnits, parseUnits } from "viem";
import { loadConfig } from "./config.js";
import { readPoolState } from "./pool.js";
import { executeSwap, quotePlan, type SwapPlan } from "./executor.js";
import { makePublicClient, tokenBalance } from "./wallet.js";

/**
 * One-shot SELL of an exact WHSK amount into USDC through the agent's own
 * executor path (quotePlan -> executeSwap: simulate first, send only on a
 * successful simulation). Used to prove the trade path end-to-end with a
 * small, explicit size instead of waiting for an SMA signal.
 *
 * Usage:
 *   node dist/swap-once.js sell-whsk <WHSK amount> --execute
 *
 * Without --execute it runs the full quote + simulation in dry-run mode and
 * sends nothing. With --execute it needs PRIVATE_KEY in the environment.
 */

function ts(): string {
  return new Date().toISOString();
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const execute = argv.includes("--execute");
  const positional = argv.filter((a) => !a.startsWith("--"));
  const [cmd, amountStr] = positional;
  if (cmd !== "sell-whsk" || amountStr === undefined) {
    throw new Error("Usage: swap-once.js sell-whsk <WHSK amount> [--execute]");
  }

  const cfg = loadConfig();
  if (execute && !cfg.privateKey) {
    throw new Error("--execute requires PRIVATE_KEY in the environment");
  }
  const client = makePublicClient(cfg);

  const state = await readPoolState(client, cfg);
  const tradeIsToken1 = state.token1.toLowerCase() === cfg.tradeTokenAddress.toLowerCase();
  const tradeDec = tradeIsToken1 ? state.decimals1 : state.decimals0;
  const quoteDec = tradeIsToken1 ? state.decimals0 : state.decimals1;
  const spot = state.tradePriceInQuote;

  const amountIn = parseUnits(amountStr, tradeDec);
  const whskBefore = await tokenBalance(client, cfg.tradeTokenAddress, cfg.agentAddress);
  const usdcBefore = await tokenBalance(client, cfg.quoteTokenAddress, cfg.agentAddress);
  console.log(
    `[${ts()}] pre-swap | block=${state.blockNumber} spot=1 WHSK = ${spot.toFixed(8)} USDC (tick ${state.tick}) ` +
      `| balances: WHSK=${formatUnits(whskBefore, tradeDec)} USDC=${formatUnits(usdcBefore, quoteDec)}`,
  );
  if (whskBefore < amountIn) {
    throw new Error(`Insufficient WHSK: have ${formatUnits(whskBefore, tradeDec)}, want to sell ${amountStr}`);
  }

  const rawPlan: SwapPlan = {
    tokenIn: cfg.tradeTokenAddress,
    tokenOut: cfg.quoteTokenAddress,
    amountIn,
    amountInHuman: `${amountStr} WHSK`,
    tokenInSymbol: "WHSK",
    expectedOut: null,
    amountOutMinimum: 0n,
  };
  const plan = await quotePlan(client, cfg, rawPlan);
  console.log(
    `[${ts()}] plan: swap ${plan.amountInHuman} -> USDC | expectedOut=${plan.expectedOut !== null ? formatUnits(plan.expectedOut, quoteDec) : "n/a"} USDC ` +
      `minOut=${formatUnits(plan.amountOutMinimum, quoteDec)} USDC (slippage ${cfg.slippageBps} bps)`,
  );

  const result = await executeSwap(client, cfg, plan, execute);
  console.log(
    `[${ts()}] executor[${result.mode}]: simulation ${result.simulationOk ? "OK" : "FAILED"} — ${result.simulationDetail}` +
      (result.txHash ? ` | tx=${result.txHash}` : " | no transaction sent"),
  );
  if (!result.simulationOk) {
    process.exitCode = 2;
    return;
  }
  if (!execute || !result.txHash) return;

  const receipt = await client.getTransactionReceipt({ hash: result.txHash as `0x${string}` });
  const whskAfter = await tokenBalance(client, cfg.tradeTokenAddress, cfg.agentAddress);
  const usdcAfter = await tokenBalance(client, cfg.quoteTokenAddress, cfg.agentAddress);
  const usdcDelta = usdcAfter - usdcBefore;
  const executedPrice = Number(formatUnits(usdcDelta, quoteDec)) / Number(amountStr);
  const impactPct = ((executedPrice - spot) / spot) * 100;
  console.log(
    `[${ts()}] post-swap | receipt status=${receipt.status} gasUsed=${receipt.gasUsed} block=${receipt.blockNumber} ` +
      `| balances: WHSK=${formatUnits(whskAfter, tradeDec)} USDC=${formatUnits(usdcAfter, quoteDec)}`,
  );
  console.log(
    `[${ts()}] executed: received ${formatUnits(usdcDelta, quoteDec)} USDC for ${amountStr} WHSK ` +
      `| executed price=${executedPrice.toFixed(8)} USDC/WHSK vs pre-swap spot ${spot.toFixed(8)} (${impactPct >= 0 ? "+" : ""}${impactPct.toFixed(2)}%)`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
