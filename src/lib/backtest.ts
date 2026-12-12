// Backtester: same exit rules vs buy-and-hold on historical OHLCV.
//
// Honesty rules:
// - Decisions are made on candle closes; peak tracks closes too.
// - Every simulated sell pays feePct + slippagePct, shown next to results.
// - Buy-and-hold pays the same exit cost at the end, so the comparison is fair.
// - If the token died (series ends near zero), hold reflects that — no
//   survivorship trimming.

import type { Candle, RulesConfig } from './types';
import { pick } from './i18n.ts';

export interface BacktestTrade {
  time: number;
  price: number;
  action: string;
  proceedsUsd: number;
  realisedUsd: number;
}

export interface BacktestResult {
  equityRules: { time: number; value: number }[];
  equityHold: { time: number; value: number }[];
  trades: BacktestTrade[];
  finalRulesUsd: number;
  finalHoldUsd: number;
  returnRulesPct: number;
  returnHoldPct: number;
  maxDrawdownRulesPct: number;
  maxDrawdownHoldPct: number;
  lockedUsd: number;
}

export function runBacktest(
  candles: Candle[],
  cfg: RulesConfig,
  initialUsd: number,
  feePct: number,
  slippagePct: number,
): BacktestResult {
  if (candles.length < 2) {
    return {
      equityRules: [],
      equityHold: [],
      trades: [],
      finalRulesUsd: initialUsd,
      finalHoldUsd: initialUsd,
      returnRulesPct: 0,
      returnHoldPct: 0,
      maxDrawdownRulesPct: 0,
      maxDrawdownHoldPct: 0,
      lockedUsd: 0,
    };
  }

  const entry = candles[0].close;
  const initialQty = initialUsd / entry;
  let qty = initialQty;
  let cash = 0;
  let peak = entry;
  let tp1Done = false;
  let locked = 0;
  const trades: BacktestTrade[] = [];
  const equityRules: { time: number; value: number }[] = [];
  const equityHold: { time: number; value: number }[] = [];

  const sell = (time: number, price: number, frac: number, action: string) => {
    const sellQty = qty * frac;
    if (sellQty <= 0) return;
    const proceeds = sellQty * price * (1 - slippagePct / 100) * (1 - feePct / 100);
    const realised = proceeds - sellQty * entry;
    cash += proceeds;
    locked += realised;
    qty -= sellQty;
    trades.push({ time, price, action, proceedsUsd: proceeds, realisedUsd: realised });
  };

  for (const c of candles) {
    const price = c.close;
    peak = Math.max(peak, price);
    if (qty > 0) {
      const multiple = price / entry;
      const pnlPct = (multiple - 1) * 100;
      const pullback = peak > 0 ? (1 - price / peak) * 100 : 0;
      if (pnlPct <= -cfg.stopLossPct) {
        sell(c.time, price, 1, pick(`Stop-loss exit (${cfg.stopLossPct}% below entry)`, `止损退出（跌破入场价 ${cfg.stopLossPct}%）`));
      } else if (multiple >= cfg.tp2Multiple) {
        sell(c.time, price, 1, pick(`Reached ${cfg.tp2Multiple}x — sell the rest`, `涨到 ${cfg.tp2Multiple} 倍，卖出剩余仓位`));
      } else if (peak > entry * 1.2 && pullback >= cfg.pullbackPct) {
        sell(c.time, price, 1, pick(`${cfg.pullbackPct}% pullback from peak — exit all`, `距最高价回撤 ${cfg.pullbackPct}%，全部退出`));
      } else if (!tp1Done && multiple >= cfg.tp1Multiple) {
        sell(c.time, price, cfg.tp1SellFrac, pick(`Reached ${cfg.tp1Multiple}x — sell ${Math.round(cfg.tp1SellFrac * 100)}%`, `涨到 ${cfg.tp1Multiple} 倍，卖出 ${Math.round(cfg.tp1SellFrac * 100)}%`));
        tp1Done = true;
      }
    }
    equityRules.push({ time: c.time, value: cash + qty * price });
    equityHold.push({ time: c.time, value: initialQty * price });
  }

  const last = candles[candles.length - 1];
  // Mark remaining rules position to market net of exit costs; same for hold.
  const exitCost = (1 - slippagePct / 100) * (1 - feePct / 100);
  const finalRules = cash + qty * last.close * exitCost;
  const finalHold = initialQty * last.close * exitCost;
  if (equityRules.length) equityRules[equityRules.length - 1].value = finalRules;
  if (equityHold.length) equityHold[equityHold.length - 1].value = finalHold;

  return {
    equityRules,
    equityHold,
    trades,
    finalRulesUsd: finalRules,
    finalHoldUsd: finalHold,
    returnRulesPct: (finalRules / initialUsd - 1) * 100,
    returnHoldPct: (finalHold / initialUsd - 1) * 100,
    maxDrawdownRulesPct: maxDrawdown(equityRules.map((p) => p.value)),
    maxDrawdownHoldPct: maxDrawdown(equityHold.map((p) => p.value)),
    lockedUsd: locked,
  };
}

function maxDrawdown(values: number[]): number {
  let peak = -Infinity;
  let worst = 0;
  for (const v of values) {
    peak = Math.max(peak, v);
    if (peak > 0) worst = Math.max(worst, ((peak - v) / peak) * 100);
  }
  return worst;
}
