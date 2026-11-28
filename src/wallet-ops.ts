import { formatUnits, parseUnits } from "viem";
import { loadConfig } from "./config.js";
import { readPoolState } from "./pool.js";
import {
  approveToken,
  makePublicClient,
  makeWalletClients,
  nativeBalance,
  tokenAllowance,
  tokenBalance,
  wrapHsk,
} from "./wallet.js";

/**
 * Operator CLI for wallet preparation steps (funding the agent wallet).
 *
 * Usage:
 *   node dist/wallet-ops.js balances            — HSK / WHSK / USDC balances + router allowance (read-only, no key needed)
 *   node dist/wallet-ops.js wrap <HSK amount>   — wrap native HSK into WHSK (needs PRIVATE_KEY)
 *   node dist/wallet-ops.js approve <WHSK amt>  — approve SwapRouter02 to spend WHSK (needs PRIVATE_KEY)
 *
 * Each write waits for its receipt and prints the tx hash + gas used so the
 * step can be verified on-chain before the next one is taken.
 */

function ts(): string {
  return new Date().toISOString();
}

async function balances(): Promise<void> {
  const cfg = loadConfig();
  const client = makePublicClient(cfg);
  const state = await readPoolState(client, cfg);
  const me = cfg.agentAddress;
  const tradeIsToken1 = state.token1.toLowerCase() === cfg.tradeTokenAddress.toLowerCase();
  const tradeDec = tradeIsToken1 ? state.decimals1 : state.decimals0;
  const quoteDec = tradeIsToken1 ? state.decimals0 : state.decimals1;
  const [hsk, whsk, usdc, allowance] = await Promise.all([
    nativeBalance(client, me),
    tokenBalance(client, cfg.tradeTokenAddress, me),
    tokenBalance(client, cfg.quoteTokenAddress, me),
    tokenAllowance(client, cfg.tradeTokenAddress, me, cfg.routerAddress),
  ]);
  console.log(`[${ts()}] balances for ${me} @ block ${state.blockNumber}`);
  console.log(`  HSK       : ${formatUnits(hsk, 18)}`);
  console.log(`  WHSK      : ${formatUnits(whsk, tradeDec)}`);
  console.log(`  USDC      : ${formatUnits(usdc, quoteDec)}`);
  console.log(`  WHSK allowance -> router ${cfg.routerAddress}: ${formatUnits(allowance, tradeDec)}`);
  console.log(`  pool spot : 1 WHSK = ${state.tradePriceInQuote.toFixed(8)} USDC (tick ${state.tick})`);
}

async function wrap(amountHsk: string): Promise<void> {
  const cfg = loadConfig();
  const clients = makeWalletClients(cfg);
  if (clients.account.address.toLowerCase() !== cfg.agentAddress.toLowerCase()) {
    throw new Error(`PRIVATE_KEY address ${clients.account.address} != AGENT_ADDRESS ${cfg.agentAddress}`);
  }
  const amount = parseUnits(amountHsk, 18);
  const before = await nativeBalance(clients.publicClient, clients.account.address);
  if (before < amount) {
    throw new Error(`Insufficient HSK: have ${formatUnits(before, 18)}, want to wrap ${amountHsk}`);
  }
  const res = await wrapHsk(clients, cfg, amount);
  const whskAfter = await tokenBalance(clients.publicClient, cfg.tradeTokenAddress, clients.account.address);
  console.log(
    `[${ts()}] wrap: deposited ${amountHsk} HSK -> WHSK | tx=${res.txHash} status=${res.status} gasUsed=${res.gasUsed} | WHSK balance now ${formatUnits(whskAfter, 18)}`,
  );
}

async function approve(amountWhsk: string): Promise<void> {
  const cfg = loadConfig();
  const clients = makeWalletClients(cfg);
  if (clients.account.address.toLowerCase() !== cfg.agentAddress.toLowerCase()) {
    throw new Error(`PRIVATE_KEY address ${clients.account.address} != AGENT_ADDRESS ${cfg.agentAddress}`);
  }
  const state = await readPoolState(clients.publicClient, cfg);
  const tradeIsToken1 = state.token1.toLowerCase() === cfg.tradeTokenAddress.toLowerCase();
  const tradeDec = tradeIsToken1 ? state.decimals1 : state.decimals0;
  const amount = parseUnits(amountWhsk, tradeDec);
  const res = await approveToken(clients, cfg.tradeTokenAddress, cfg.routerAddress, amount);
  const allowance = await tokenAllowance(
    clients.publicClient,
    cfg.tradeTokenAddress,
    clients.account.address,
    cfg.routerAddress,
  );
  if (res === null) {
    console.log(`[${ts()}] approve: existing allowance already covers ${amountWhsk} WHSK — no tx sent`);
  } else {
    console.log(
      `[${ts()}] approve: WHSK -> router ${cfg.routerAddress} | tx=${res.txHash} status=${res.status} gasUsed=${res.gasUsed}`,
    );
  }
  console.log(`  allowance now: ${formatUnits(allowance, tradeDec)} WHSK`);
}

async function main(): Promise<void> {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "balances") {
    await balances();
  } else if (cmd === "wrap" && arg !== undefined) {
    await wrap(arg);
  } else if (cmd === "approve" && arg !== undefined) {
    await approve(arg);
  } else {
    throw new Error("Usage: wallet-ops.js balances | wrap <HSK amount> | approve <WHSK amount>");
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
