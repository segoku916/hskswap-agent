import { formatUnits, parseUnits } from "viem";
import { loadConfig } from "./config.js";
import { readPoolState } from "./pool.js";
import { executeSwap, quotePlan, type SwapPlan } from "./executor.js";
import { makePublicClient, tokenBalance } from "./wallet.js";

/**
 * One-shot swap of an exact amount through the agent's own executor path
 * (quotePlan -> executeSwap: simulate first, send only on a successful
 * simulation). Used to prove the trade path end-to-end with a small,
 * explicit size instead of waiting for an SMA signal, and to make
 * deliberate market moves (e.g. from a second wallet) that the agent
 * then reacts to.
 *
 * Usage:
 *   node dist/swap-once.js sell-whsk <WHSK amount> [--execute]
 *   node dist/swap-once.js buy-usdc  <USDC amount> [--execute]
 *
 * Without --execute it runs the full quote + simulation in dry-run mode and
 * sends nothing. With --execute it needs PRIVATE_KEY in the environment.
 * The seller/buyer is AGENT_ADDRESS (must match the PRIVATE_KEY account).
 */

function ts(): string {
  return new Date().toISOString();
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const execute = argv.includes("--execute");
  const positional = argv.filter((a) => !a.startsWith("--"));
  const [cmd, amountStr] = positional;
  if ((cmd !== "sell-whsk" && cmd !== "buy-usdc") || amountStr === undefined) {
    throw new Error("Usage: swap-once.js sell-whsk <WHSK amount> [--execute] | buy-usdc <USDC amount> [--execute]");
  }
  const selling = cmd === "sell-whsk";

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

  const tokenIn = selling ? cfg.tradeTokenAddress : cfg.quoteTokenAddress;
  const tokenOut = selling ? cfg.quoteTokenAddress : cfg.tradeTokenAddress;
  const inDec = selling ? tradeDec : quoteDec;
  const outDec = selling ? quoteDec : tradeDec;
  const inSymbol = selling ? "WHSK" : "USDC";
  const outSymbol = selling ? "USDC" : "WHSK";

  const amountIn = parseUnits(amountStr, inDec);
  const inBefore = await tokenBalance(client, tokenIn, cfg.agentAddress);
  const outBefore = await tokenBalance(client, tokenOut, cfg.agentAddress);
  const whskBefore = selling ? inBefore : outBefore;
  const usdcBefore = selling ? outBefore : inBefore;
  console.log(
    `[${ts()}] pre-swap | block=${state.blockNumber} spot=1 WHSK = ${spot.toFixed(8)} USDC (tick ${state.tick}) ` +
      `| balances: WHSK=${formatUnits(whskBefore, tradeDec)} USDC=${formatUnits(usdcBefore, quoteDec)}`,
  );
  if (inBefore < amountIn) {
    throw new Error(`Insufficient ${inSymbol}: have ${formatUnits(inBefore, inDec)}, want to spend ${amountStr}`);
  }

  const rawPlan: SwapPlan = {
    tokenIn,
    tokenOut,
    amountIn,
    amountInHuman: `${amountStr} ${inSymbol}`,
    tokenInSymbol: inSymbol,
    expectedOut: null,
    amountOutMinimum: 0n,
  };
  const plan = await quotePlan(client, cfg, rawPlan);
  console.log(
    `[${ts()}] plan: swap ${plan.amountInHuman} -> ${outSymbol} | expectedOut=${plan.expectedOut !== null ? formatUnits(plan.expectedOut, outDec) : "n/a"} ${outSymbol} ` +
      `minOut=${formatUnits(plan.amountOutMinimum, outDec)} ${outSymbol} (slippage ${cfg.slippageBps} bps)`,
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
  const inAfter = await tokenBalance(client, tokenIn, cfg.agentAddress);
  const outAfter = await tokenBalance(client, tokenOut, cfg.agentAddress);
  const whskAfter = selling ? inAfter : outAfter;
  const usdcAfter = selling ? outAfter : inAfter;
  const outDelta = outAfter - outBefore;
  // Executed price in USDC per WHSK, comparable to spot on both directions.
  const executedPrice = selling
    ? Number(formatUnits(outDelta, quoteDec)) / Number(amountStr)
    : Number(amountStr) / Number(formatUnits(outDelta, tradeDec));
  const impactPct = ((executedPrice - spot) / spot) * 100;
  console.log(
    `[${ts()}] post-swap | receipt status=${receipt.status} gasUsed=${receipt.gasUsed} block=${receipt.blockNumber} ` +
      `| balances: WHSK=${formatUnits(whskAfter, tradeDec)} USDC=${formatUnits(usdcAfter, quoteDec)}`,
  );
  console.log(
    `[${ts()}] executed: received ${formatUnits(outDelta, outDec)} ${outSymbol} for ${amountStr} ${inSymbol} ` +
      `| executed price=${executedPrice.toFixed(8)} USDC/WHSK vs pre-swap spot ${spot.toFixed(8)} (${impactPct >= 0 ? "+" : ""}${impactPct.toFixed(2)}%)`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
