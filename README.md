# HSKSwap Agent — rules-based SMA-crossover trading agent

A transparent, rules-based trading agent for **HSKSwap** (the Uniswap V3
deployment on HSK Chain), running on **HSK Chain testnet** (chain ID 133).
Built for the **HSK Chain Horizon Hackathon (Seoul), Track 1 — AI Agent
Trading**.

The agent watches one pool — **WHSK / USDC** (0.3% fee tier) — samples its
spot price on a fixed interval, and trades on a classic **5/20 simple
moving-average (SMA) crossover**. No machine learning, no hidden parameters:
every decision in the log can be reproduced from the logged prices and the
two window sizes.

> **Honest framing.** This is a testnet demonstration. The HSKSwap testnet
> pool is tiny (on the order of $14 of liquidity when measured), prices
> barely move, and trade sizes are deliberately small. Track 1 is judged on
> functionality and design, not on PnL — and this project is built to be
> judged exactly that way: a complete, verifiable trade path
> (read → decide → quote → simulate → send) running against a live DEX.

## The strategy

The agent samples the pool's spot price (from `slot0`) every poll interval
(default 10 s) and maintains two averages of the sampled series:

- **Short SMA** — mean of the last 5 samples.
- **Long SMA** — mean of the last 20 samples.

| Condition | Action |
|---|---|
| Short SMA crosses from ≤ long SMA to **above** it | **BUY** WHSK with a fixed amount of USDC |
| Short SMA crosses from ≥ long SMA to **below** it | **SELL** the spot-equivalent amount of WHSK |
| Anything else (including warm-up) | **HOLD** — log and wait |

Trade size is fixed by configuration (`TRADE_AMOUNT_USDC`, default 1.00
USDC); the SELL size is the WHSK amount that size buys at the current spot
price. Slippage protection comes from QuoterV2: `amountOutMinimum` is the
quoted output minus `SLIPPAGE_BPS` (default 100 bps = 1%).

## Architecture

TypeScript (strict, NodeNext ESM) on Node ≥ 22, using
[viem](https://viem.sh) for all chain interaction. One responsibility per
module:

| Module | Responsibility |
|---|---|
| `src/config.ts` | Environment-driven configuration with validated defaults for the verified testnet deployment. The private key is read from the `PRIVATE_KEY` environment variable only. |
| `src/pool.ts` | Reads live pool state — `slot0` (spot price + tick), active liquidity, token ordering and decimals — and derives the trade token's spot price in quote-token units. Also hosts the shared ERC20 ABI. |
| `src/strategy.ts` | The SMA-crossover rule. Pure and deterministic: prices in, decision out (`BUY` / `SELL` / `HOLD` + a human-readable reason). No I/O, so it is trivially unit-testable. |
| `src/executor.ts` | Builds the `exactInputSingle` swap for a signal, prices it with QuoterV2, **simulates it with `eth_call`**, and sends it only in execute mode after a successful simulation (sending an ERC20 approval first when the allowance is short). |
| `src/wallet.ts` | Operator-side wallet primitives the strategy loop never performs itself: balance/allowance reads, wrapping native HSK into WHSK (`deposit()`), and exact-amount router approvals. Every write is simulated first and waits for its receipt. |
| `src/agent.ts` | The main polling loop: read pool → feed strategy → log the decision → on a signal, quote + simulate (+ send in execute mode). Supports `--iterations` / `--interval` for bounded runs. |
| `src/wallet-ops.ts` | Operator CLI for wallet preparation: `balances` (read-only), `wrap <amount>`, `approve <amount>` — each write prints its tx hash and gas used. |
| `src/swap-once.ts` | One-shot SELL of an exact WHSK amount through the same executor path (`quotePlan` → `executeSwap`). Used to prove the trade path end-to-end with an explicit small size instead of waiting for an SMA signal. |

## Safety design

- **Dry-run by default.** The agent builds each swap, quotes it, and
  simulates it with `eth_call`. Nothing is signed, nothing is sent.
- **Simulation before every send.** In execute mode a swap (and a wrap) is
  broadcast only if its `eth_call` simulation succeeded first.
- **Two explicit gates for real transactions:** the process must be started
  with `--execute` **and** `PRIVATE_KEY` must be present in the environment.
- **No keys on disk, ever.** The key is never read from a file and never
  logged; `.env` and `keys/` are git-ignored.
- **Bounded blast radius.** Exact-amount approvals (never unlimited),
  a fixed small trade size, slippage-capped minimum output, and a chain-ID
  check at startup (the agent refuses to run against the wrong network).
- **Testnet only.** All defaults point at HSK Chain testnet (chain 133) and
  testnet token contracts. The wallet used holds testnet funds only.

## How to run

```bash
npm install
npm run build
```

### 1. Dry-run (no key needed, sends nothing)

```bash
# Six polls at 2-second intervals against live testnet state
node dist/agent.js --iterations 6 --interval 2000

# Continuous dry-run at the configured 10 s interval
npm start
```

Typical log line:

```
[...] block=36353605 pair=WHSK/USDC price=0.00264256 USDC tick=… liquidity=… sma5=… sma20=… decision=HOLD (no crossover …)
```

### 2. Prepare the wallet (operator steps)

The agent wallet (`AGENT_ADDRESS`) needs native HSK for gas and WHSK (or
USDC) to trade. Get testnet HSK from the faucet
(<https://hashkeychain.net/faucet>), then:

```bash
export PRIVATE_KEY=0x…   # testnet wallet key — environment only, never a file

npm run wallet -- balances        # HSK / WHSK / USDC balances + router allowance
npm run wallet -- wrap 1.0        # wrap 1.0 HSK into WHSK
npm run wallet -- approve 1.0     # approve SwapRouter02 to spend 1.0 WHSK
```

`balances` is read-only and needs no key. `wrap` / `approve` verify that the
key's address matches `AGENT_ADDRESS` before sending anything.

### 3. One-shot swap (explicit size)

```bash
# Quote + simulate only
npm run swap-once -- sell-whsk 0.05

# Actually send it (same gates: --execute + PRIVATE_KEY)
npm run swap-once -- sell-whsk 0.05 --execute
```

### 4. Autonomous execute mode

```bash
export PRIVATE_KEY=0x…
node dist/agent.js --execute            # trades on SMA signals as they occur
node dist/agent.js --execute --iterations 50 --interval 5000
```

### Configuration

Everything is environment-driven — see [`.env.example`](.env.example) for
the full list (RPC URL, contract addresses, windows, trade size, slippage).
The defaults are the verified testnet deployment in the table below, so the
agent runs with zero configuration for a dry-run.

## Contracts (HSK Chain testnet, chain 133)

HSKSwap is the Uniswap V3 deployment on HSK Chain. HashKey's public docs do
not publish its testnet addresses, so every address below was verified
on-chain: each periphery contract's `factory()` resolves to the single
factory, the primary router's `WETH9()` returns WHSK, and the target pool's
`slot0` / liquidity / balances and a live QuoterV2 quote were all read
directly from the testnet RPC.

| Contract | Address |
|---|---|
| V3 Factory | `0x2dc2c21d1049f786c535bf9d45f999db5474f3a0` |
| SwapRouter02 | `0xa6914E66690c6794244B5f66a09eAEbf66254237` |
| QuoterV2 | `0x5a850f9b26e01C0A10D0B3104E15F2BCD4889070` |
| WHSK (wrapped native) | `0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6` |
| USDC (pool counterparty) | `0x93F960a8DAB5A541e93e6DdaCD54F49a1750DE81` |
| Target pool — WHSK/USDC, 0.3% (fee 3000) | `0x9d402031ba8735613c28fbe2aad4db140dfd3061` |

Agent wallet (testnet): `0xb216470F29a3c924245b38531BeF7Ae6Cfdaa6e7`

## On-chain proof

The full trade path — wrap, approve, swap — has been executed on HSK
testnet through this codebase's own modules (explorer:
<https://testnet-explorer.hskchain.net>):

| Step | Transaction |
|---|---|
| Wrap 1.0 HSK → WHSK | [`0x5a7cbdb4e668637c2582e6b20c6b1c8c34fa1247a05b77be07bd8dade1461dca`](https://testnet-explorer.hskchain.net/tx/0x5a7cbdb4e668637c2582e6b20c6b1c8c34fa1247a05b77be07bd8dade1461dca) |
| Approve SwapRouter02 for WHSK | [`0xa4cd971d24fbc41569f743ed11ccd47ff8999ca5feeed1c999846ec1489f21cc`](https://testnet-explorer.hskchain.net/tx/0xa4cd971d24fbc41569f743ed11ccd47ff8999ca5feeed1c999846ec1489f21cc) |
| Swap 0.05 WHSK → 0.000131 USDC | [`0x47b9ff4599459dc70cd890a7af9d5a790d11fc5c791277f5942c26b6cc1f836f`](https://testnet-explorer.hskchain.net/tx/0x47b9ff4599459dc70cd890a7af9d5a790d11fc5c791277f5942c26b6cc1f836f) |

The swap executed at **0.00262 USDC/WHSK** against a pre-swap spot of
**0.00264** (≈ −0.8% — the 0.3% pool fee plus price impact in a very small
pool, exactly as expected at this size). After the proof, the agent was run
again in dry-run mode and logged normal `HOLD` decisions against the
post-swap pool state.

## Known limitations

- The testnet price is nearly static and the pool holds only ~$14, so
  natural SMA crossovers are rare and any trade moves the price. This is a
  property of the testnet environment, not of the strategy; the one-shot
  CLI exists precisely so the execution path can be demonstrated on demand.
- Price sampling uses `slot0` spot (no TWAP oracle); acceptable for a
  testnet demo, not for production trading.
- The strategy is intentionally minimal — it demonstrates the agent loop,
  risk gates, and verifiable execution, not trading sophistication.

## License

MIT
