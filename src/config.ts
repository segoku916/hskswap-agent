/**
 * Agent configuration — everything is env-driven with defaults taken from the
 * verified HSKSwap testnet deployment (see the "Contracts" section of
 * README.md for the addresses and how they were verified on-chain).
 *
 * No secrets live in this file. The wallet private key is read from the
 * PRIVATE_KEY environment variable only, and only used in --execute mode.
 * Never commit a real key.
 */

export interface AgentConfig {
  /** HSK Chain testnet JSON-RPC endpoint. */
  rpcUrl: string;
  /** HSK Chain testnet chain id (133). */
  chainId: number;
  /** HSKSwap (Uniswap V3) factory on testnet. */
  factoryAddress: `0x${string}`;
  /** SwapRouter02 used for swaps. */
  routerAddress: `0x${string}`;
  /** QuoterV2 used for expected-out / min-out calculations. */
  quoterAddress: `0x${string}`;
  /** The V3 pool the agent watches and trades. */
  poolAddress: `0x${string}`;
  /** Pool fee tier in hundredths of a bip (3000 = 0.3%). */
  feeTier: number;
  /** The token whose price is tracked and which is bought/sold (WHSK). */
  tradeTokenAddress: `0x${string}`;
  /** The quote token prices are expressed in (USDC). */
  quoteTokenAddress: `0x${string}`;
  /** Milliseconds between price samples. */
  pollIntervalMs: number;
  /** Short moving-average window (samples). */
  shortWindow: number;
  /** Long moving-average window (samples). */
  longWindow: number;
  /** Trade size for BUY signals, in quote-token units (e.g. "1.00" USDC). */
  tradeAmountQuote: string;
  /** Slippage tolerance for amountOutMinimum, in basis points. */
  slippageBps: number;
  /** Public address used as sender/recipient for dry-run simulations. */
  agentAddress: `0x${string}`;
  /** Wallet private key from env — only present/used in --execute mode. */
  privateKey?: `0x${string}`;
}

function asAddress(value: string | undefined, fallback: string): `0x${string}` {
  const v = (value ?? fallback).trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) {
    throw new Error(`Invalid EVM address in config: ${v}`);
  }
  return v as `0x${string}`;
}

function asPrivateKey(value: string | undefined): `0x${string}` | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const v = value.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(v)) {
    throw new Error("Invalid PRIVATE_KEY in environment (expected 0x + 64 hex chars)");
  }
  return v as `0x${string}`;
}

function asInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid ${name}: ${value}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  return {
    rpcUrl: env.HSK_RPC_URL?.trim() || "https://testnet.hsk.xyz",
    chainId: asInt(env.HSK_CHAIN_ID, 133, "HSK_CHAIN_ID"),
    factoryAddress: asAddress(env.FACTORY_ADDRESS, "0x2dc2c21d1049f786c535bf9d45f999db5474f3a0"),
    routerAddress: asAddress(env.ROUTER_ADDRESS, "0xa6914E66690c6794244B5f66a09eAEbf66254237"),
    quoterAddress: asAddress(env.QUOTER_ADDRESS, "0x5a850f9b26e01C0A10D0B3104E15F2BCD4889070"),
    poolAddress: asAddress(env.POOL_ADDRESS, "0x9d402031ba8735613c28fbe2aad4db140dfd3061"),
    feeTier: asInt(env.FEE_TIER, 3000, "FEE_TIER"),
    tradeTokenAddress: asAddress(env.TRADE_TOKEN_ADDRESS, "0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6"),
    quoteTokenAddress: asAddress(env.QUOTE_TOKEN_ADDRESS, "0x93F960a8DAB5A541e93e6DdaCD54F49a1750DE81"),
    pollIntervalMs: asInt(env.POLL_INTERVAL_MS, 10_000, "POLL_INTERVAL_MS"),
    shortWindow: asInt(env.SHORT_WINDOW, 5, "SHORT_WINDOW"),
    longWindow: asInt(env.LONG_WINDOW, 20, "LONG_WINDOW"),
    tradeAmountQuote: env.TRADE_AMOUNT_USDC?.trim() || "1.00",
    slippageBps: asInt(env.SLIPPAGE_BPS, 100, "SLIPPAGE_BPS"),
    agentAddress: asAddress(env.AGENT_ADDRESS, "0xb216470F29a3c924245b38531BeF7Ae6Cfdaa6e7"),
    privateKey: asPrivateKey(env.PRIVATE_KEY),
  };
}
