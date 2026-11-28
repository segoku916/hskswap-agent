import { parseAbi, type PublicClient } from "viem";
import type { AgentConfig } from "./config.js";

/**
 * Reads live state from the watched Uniswap V3 pool: slot0 (spot price),
 * active liquidity, and the pool's token ordering/decimals, and derives the
 * human-readable spot price of the trade token in quote-token units.
 */

export const poolAbi = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
]);

export const erc20Abi = parseAbi([
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

export interface PoolState {
  blockNumber: bigint;
  pool: `0x${string}`;
  token0: `0x${string}`;
  token1: `0x${string}`;
  symbol0: string;
  symbol1: string;
  decimals0: number;
  decimals1: number;
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  /** Spot price of the config's trade token, in quote-token units (e.g. USDC per WHSK). */
  tradePriceInQuote: number;
}

const Q96 = 2n ** 96n;

export async function readPoolState(
  client: PublicClient,
  cfg: AgentConfig,
): Promise<PoolState> {
  const blockNumber = await client.getBlockNumber();
  const [slot0, liquidity, token0, token1] = await Promise.all([
    client.readContract({ address: cfg.poolAddress, abi: poolAbi, functionName: "slot0" }),
    client.readContract({ address: cfg.poolAddress, abi: poolAbi, functionName: "liquidity" }),
    client.readContract({ address: cfg.poolAddress, abi: poolAbi, functionName: "token0" }),
    client.readContract({ address: cfg.poolAddress, abi: poolAbi, functionName: "token1" }),
  ]);
  const [decimals0, decimals1, symbol0, symbol1] = await Promise.all([
    client.readContract({ address: token0, abi: erc20Abi, functionName: "decimals" }),
    client.readContract({ address: token1, abi: erc20Abi, functionName: "decimals" }),
    client.readContract({ address: token0, abi: erc20Abi, functionName: "symbol" }),
    client.readContract({ address: token1, abi: erc20Abi, functionName: "symbol" }),
  ]);

  const sqrtPriceX96 = slot0[0];
  const tick = slot0[1];
  // rawPrice = token1_raw per token0_raw = (sqrtPriceX96 / 2^96)^2
  const rawPrice =
    (Number(sqrtPriceX96) / Number(Q96)) ** 2;
  // Price of token1 in token0, human units:
  //   (raw0 per raw1) adjusted by decimals = 10^(dec1-dec0) / rawPrice
  const priceToken1InToken0 = 10 ** (decimals1 - decimals0) / rawPrice;
  // Price of token0 in token1, human units:
  const priceToken0InToken1 = rawPrice * 10 ** (decimals0 - decimals1);

  // Express the price of the configured trade token in the quote token,
  // whichever side of the pool each token sits on.
  let tradePriceInQuote: number;
  if (token1.toLowerCase() === cfg.tradeTokenAddress.toLowerCase()) {
    tradePriceInQuote = priceToken1InToken0;
  } else if (token0.toLowerCase() === cfg.tradeTokenAddress.toLowerCase()) {
    tradePriceInQuote = priceToken0InToken1;
  } else {
    throw new Error(
      `Configured trade token ${cfg.tradeTokenAddress} is not in pool ${cfg.poolAddress} (token0=${token0}, token1=${token1})`,
    );
  }

  return {
    blockNumber,
    pool: cfg.poolAddress,
    token0,
    token1,
    symbol0,
    symbol1,
    decimals0,
    decimals1,
    sqrtPriceX96,
    tick,
    liquidity,
    tradePriceInQuote,
  };
}
