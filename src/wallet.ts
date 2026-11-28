import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  parseAbi,
  type Chain,
  type HttpTransport,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { AgentConfig } from "./config.js";
import { erc20Abi } from "./pool.js";

/**
 * Wallet operations the strategy loop itself never performs: reading
 * balances, wrapping native HSK into WHSK (WETH9-style deposit), and
 * granting ERC20 allowances to the router.
 *
 * These are operator actions (funding/preparation), kept separate from the
 * executor so the agent's trade path stays exactly: quote -> simulate ->
 * send. Every write here waits for its receipt and reports gas used, so a
 * caller can verify each step on-chain before taking the next one.
 *
 * The private key comes from cfg.privateKey (PRIVATE_KEY env) only and is
 * never logged.
 */

/** WHSK is a WETH9-style wrapper: deposit() payable wraps native HSK 1:1. */
export const whskAbi = parseAbi([
  "function deposit() payable",
  "function withdraw(uint256 amount)",
]);

export function hskChain(cfg: AgentConfig): Chain {
  return defineChain({
    id: cfg.chainId,
    name: "HSK Chain Testnet",
    nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
  });
}

export function makePublicClient(cfg: AgentConfig): PublicClient {
  return createPublicClient({ transport: http(cfg.rpcUrl) });
}

export interface WalletClients {
  publicClient: PublicClient;
  walletClient: WalletClient<HttpTransport, Chain, PrivateKeyAccount>;
  account: PrivateKeyAccount;
}

/** Build signing clients from the configured PRIVATE_KEY. Throws if unset. */
export function makeWalletClients(cfg: AgentConfig): WalletClients {
  if (!cfg.privateKey) {
    throw new Error("PRIVATE_KEY is not set in the environment");
  }
  const account = privateKeyToAccount(cfg.privateKey);
  const chain = hskChain(cfg);
  return {
    publicClient: makePublicClient(cfg),
    walletClient: createWalletClient({ account, chain, transport: http(cfg.rpcUrl) }),
    account,
  };
}

export async function nativeBalance(
  client: PublicClient,
  address: `0x${string}`,
): Promise<bigint> {
  return client.getBalance({ address });
}

export async function tokenBalance(
  client: PublicClient,
  token: `0x${string}`,
  address: `0x${string}`,
): Promise<bigint> {
  return client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [address],
  });
}

export async function tokenAllowance(
  client: PublicClient,
  token: `0x${string}`,
  owner: `0x${string}`,
  spender: `0x${string}`,
): Promise<bigint> {
  return client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [owner, spender],
  });
}

export interface WriteResult {
  txHash: `0x${string}`;
  gasUsed: bigint;
  status: string;
}

/** Wrap `amountWei` of native HSK into WHSK via deposit(). */
export async function wrapHsk(
  clients: WalletClients,
  cfg: AgentConfig,
  amountWei: bigint,
): Promise<WriteResult> {
  const { walletClient, publicClient, account } = clients;
  await publicClient.simulateContract({
    account: account.address,
    address: cfg.tradeTokenAddress,
    abi: whskAbi,
    functionName: "deposit",
    value: amountWei,
  });
  const txHash = await walletClient.writeContract({
    address: cfg.tradeTokenAddress,
    abi: whskAbi,
    functionName: "deposit",
    value: amountWei,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  return { txHash, gasUsed: receipt.gasUsed, status: receipt.status };
}

/**
 * Approve `spender` for exactly `amount` of `token` if the current allowance
 * is short. Returns null (and sends nothing) when allowance already covers
 * the amount.
 */
export async function approveToken(
  clients: WalletClients,
  token: `0x${string}`,
  spender: `0x${string}`,
  amount: bigint,
): Promise<WriteResult | null> {
  const { walletClient, publicClient, account } = clients;
  const current = await tokenAllowance(publicClient, token, account.address, spender);
  if (current >= amount) return null;
  const txHash = await walletClient.writeContract({
    address: token,
    abi: erc20Abi,
    functionName: "approve",
    args: [spender, amount],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  return { txHash, gasUsed: receipt.gasUsed, status: receipt.status };
}
