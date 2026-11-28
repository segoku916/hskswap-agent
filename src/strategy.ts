/**
 * Transparent rules-based strategy: short/long simple-moving-average (SMA)
 * crossover on the sampled spot price.
 *
 * - BUY  when the short SMA crosses from at-or-below the long SMA to above it
 *        (short-term momentum turning up).
 * - SELL when the short SMA crosses from at-or-above the long SMA to below it.
 * - HOLD otherwise, including while either window is still warming up.
 *
 * No ML, no hidden state: every decision can be reproduced from the logged
 * price series and the two window sizes.
 */

export type Signal = "BUY" | "SELL" | "HOLD";

export interface StrategyDecision {
  signal: Signal;
  /** Human-readable reason, logged with every decision. */
  reason: string;
  price: number;
  shortSma: number | null;
  longSma: number | null;
  samples: number;
}

export class SmaCrossover {
  private readonly prices: number[] = [];
  private prevShort: number | null = null;
  private prevLong: number | null = null;

  constructor(
    private readonly shortWindow: number,
    private readonly longWindow: number,
  ) {
    if (shortWindow < 1 || longWindow <= shortWindow) {
      throw new Error("Require 1 <= shortWindow < longWindow");
    }
  }

  private sma(window: number): number | null {
    if (this.prices.length < window) return null;
    const slice = this.prices.slice(this.prices.length - window);
    return slice.reduce((a, b) => a + b, 0) / window;
  }

  push(price: number): StrategyDecision {
    this.prices.push(price);
    const shortSma = this.sma(this.shortWindow);
    const longSma = this.sma(this.longWindow);
    const samples = this.prices.length;

    let decision: StrategyDecision;
    if (shortSma === null || longSma === null) {
      decision = {
        signal: "HOLD",
        reason: `warming up (${samples}/${this.longWindow} samples for the long window)`,
        price,
        shortSma,
        longSma,
        samples,
      };
    } else if (
      this.prevShort !== null &&
      this.prevLong !== null &&
      this.prevShort <= this.prevLong &&
      shortSma > longSma
    ) {
      decision = {
        signal: "BUY",
        reason: `bullish crossover: short SMA ${shortSma.toFixed(8)} crossed above long SMA ${longSma.toFixed(8)}`,
        price,
        shortSma,
        longSma,
        samples,
      };
    } else if (
      this.prevShort !== null &&
      this.prevLong !== null &&
      this.prevShort >= this.prevLong &&
      shortSma < longSma
    ) {
      decision = {
        signal: "SELL",
        reason: `bearish crossover: short SMA ${shortSma.toFixed(8)} crossed below long SMA ${longSma.toFixed(8)}`,
        price,
        shortSma,
        longSma,
        samples,
      };
    } else {
      const side = shortSma >= longSma ? "above" : "below";
      decision = {
        signal: "HOLD",
        reason: `no crossover (short SMA ${side} long SMA)`,
        price,
        shortSma,
        longSma,
        samples,
      };
    }

    this.prevShort = shortSma;
    this.prevLong = longSma;
    return decision;
  }
}
