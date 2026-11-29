import {
  createWalletClient,
  http,
  parseAbi,
  parseUnits,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { AgentConfig } from "./config.js";
import { erc20Abi, type PoolState } from "./pool.js";
import type { Signal } from "./strategy.js";
import { hskChain } from "./wallet.js";

/**
 * Swap executor for SwapRouter02.exactInputSingle.
 *
 * Safety model:
 * - Dry-run (default): the swap is built, quoted, and SIMULATED with eth_call
 *   from the agent address. Nothing is signed and nothing is sent. The
 *   simulation outcome is logged verbatim — on an unfunded wallet it is
 *   expected to revert, which is itself useful proof the call is well-formed
 *   up to the balance/allowance checks.
 * - Execute (--execute + PRIVATE_KEY in env): if the router's ERC20
 *   allowance for the input token is short, the approval is sent FIRST
 *   (an allowance alone moves no funds, and without it the simulation
 *   can never succeed — the router's transferFrom reverts). The swap
 *   itself is then simulated, and only sent if the simulation succeeds.
 */

export const routerAbi = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);

export const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

export interface SwapPlan {
  tokenIn: `0x${string}`;
  tokenOut: `0x${string}`;
  amountIn: bigint;
  amountInHuman: string;
  tokenInSymbol: string;
  expectedOut: bigint | null;
  amountOutMinimum: bigint;
}

function symbolsFor(cfg: AgentConfig, state: PoolState): { trade: string; quote: string } {
  const tradeIsToken1 = state.token1.toLowerCase() === cfg.tradeTokenAddress.toLowerCase();
  return tradeIsToken1
    ? { trade: state.symbol1, quote: state.symbol0 }
    : { trade: state.symbol0, quote: state.symbol1 };
}

function decimalsFor(cfg: AgentConfig, state: PoolState): { trade: number; quote: number } {
  const tradeIsToken1 = state.token1.toLowerCase() === cfg.tradeTokenAddress.toLowerCase();
  return tradeIsToken1
    ? { trade: state.decimals1, quote: state.decimals0 }
    : { trade: state.decimals0, quote: state.decimals1 };
}

/** Build the swap implied by a BUY/SELL signal at the current pool state. */
export function buildSwapPlan(cfg: AgentConfig, state: PoolState, signal: Exclude<Signal, "HOLD">): SwapPlan {
  const { trade, quote } = symbolsFor(cfg, state);
  const dec = decimalsFor(cfg, state);
  if (signal === "BUY") {
    // Spend quote token (USDC) to buy the trade token (WHSK).
    const amountIn = parseUnits(cfg.tradeAmountQuote, dec.quote);
    return {
      tokenIn: cfg.quoteTokenAddress,
      tokenOut: cfg.tradeTokenAddress,
      amountIn,
      amountInHuman: `${cfg.tradeAmountQuote} ${quote}`,
      tokenInSymbol: quote,
      expectedOut: null,
      amountOutMinimum: 0n,
    };
  }
  // SELL: sell the WHSK amount that the configured USDC size buys at spot.
  const whskAmount = Number(cfg.tradeAmountQuote) / state.tradePriceInQuote;
  const amountIn = parseUnits(whskAmount.toFixed(dec.trade), dec.trade);
  return {
    tokenIn: cfg.tradeTokenAddress,
    tokenOut: cfg.quoteTokenAddress,
    amountIn,
    amountInHuman: `${whskAmount.toFixed(6)} ${trade}`,
    tokenInSymbol: trade,
    expectedOut: null,
    amountOutMinimum: 0n,
  };
}

/** Quote the plan with QuoterV2 and derive amountOutMinimum from slippage. */
export async function quotePlan(
  client: PublicClient,
  cfg: AgentConfig,
  plan: SwapPlan,
): Promise<SwapPlan> {
  try {
    const { result } = await client.simulateContract({
      address: cfg.quoterAddress,
      abi: quoterAbi,
      functionName: "quoteExactInputSingle",
      args: [
        {
          tokenIn: plan.tokenIn,
          tokenOut: plan.tokenOut,
          amountIn: plan.amountIn,
          fee: cfg.feeTier,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    const expectedOut = result[0];
    const minOut = (expectedOut * BigInt(10_000 - cfg.slippageBps)) / 10_000n;
    return { ...plan, expectedOut, amountOutMinimum: minOut };
  } catch {
    // Quoter unavailable — fall back to a zero min-out in the plan and let the
    // router simulation be the arbiter. Logged by the caller.
    return plan;
  }
}

export interface ExecutionResult {
  mode: "dry-run" | "execute";
  simulationOk: boolean;
  simulationDetail: string;
  txHash?: string;
}

/**
 * Simulate the swap; send it only in execute mode with a successful
 * simulation and a configured private key.
 */
export async function executeSwap(
  client: PublicClient,
  cfg: AgentConfig,
  plan: SwapPlan,
  execute: boolean,
): Promise<ExecutionResult> {
  const params = {
    tokenIn: plan.tokenIn,
    tokenOut: plan.tokenOut,
    fee: cfg.feeTier,
    recipient: cfg.agentAddress,
    amountIn: plan.amountIn,
    amountOutMinimum: plan.amountOutMinimum,
    sqrtPriceLimitX96: 0n,
  };

  if (execute && !cfg.privateKey) {
    throw new Error("--execute requires PRIVATE_KEY in the environment");
  }

  const simulate = async (): Promise<{ ok: boolean; detail: string }> => {
    try {
      await client.simulateContract({
        account: cfg.agentAddress,
        address: cfg.routerAddress,
        abi: routerAbi,
        functionName: "exactInputSingle",
        args: [params],
      });
      return { ok: true, detail: "eth_call simulation succeeded" };
    } catch (err) {
      return {
        ok: false,
        detail: `eth_call simulation reverted: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`,
      };
    }
  };

  if (!execute) {
    const sim = await simulate();
    return { mode: "dry-run", simulationOk: sim.ok, simulationDetail: sim.detail };
  }

  // Execute mode: ensure the router's allowance BEFORE simulating. With a
  // short allowance the router simulation always reverts on transferFrom,
  // so an approve-after-simulate order could never be reached.
  const account = privateKeyToAccount(cfg.privateKey as `0x${string}`);
  const wallet = createWalletClient({
    account,
    chain: hskChain(cfg),
    transport: http(cfg.rpcUrl),
  });
  const allowance = await client.readContract({
    address: plan.tokenIn,
    abi: erc20Abi,
    functionName: "allowance",
    args: [account.address, cfg.routerAddress],
  });
  if (allowance < plan.amountIn) {
    const approveHash = await wallet.writeContract({
      address: plan.tokenIn,
      abi: erc20Abi,
      functionName: "approve",
      args: [cfg.routerAddress, plan.amountIn],
    });
    await client.waitForTransactionReceipt({ hash: approveHash });
  }

  const sim = await simulate();
  if (!sim.ok) {
    return { mode: "execute", simulationOk: sim.ok, simulationDetail: sim.detail };
  }

  const txHash = await wallet.writeContract({
    address: cfg.routerAddress,
    abi: routerAbi,
    functionName: "exactInputSingle",
    args: [params],
  });
  await client.waitForTransactionReceipt({ hash: txHash });
  return { mode: "execute", simulationOk: sim.ok, simulationDetail: sim.detail, txHash };
}
