// Exit-rules engine. Pure functions — unit-tested in scripts/logic-test.ts.
//
// The rules productize one trader's hard lesson: floating profit evaporates
// when nobody watches the exit. So the exit is decided before entry:
//   sell a fraction at tp1Multiple, sell the rest at tp2Multiple,
//   exit everything on a pullbackPct fall from peak, stop out at
//   stopLossPct below entry. Caps are enforced when adding positions.

import type { Position, RuleEvent, RulesConfig } from './types';

export function pnlPct(pos: Position, price = pos.currentPrice): number {
  return (price / pos.entryPrice - 1) * 100;
}

export function floatingUsd(pos: Position, price = pos.currentPrice): number {
  return (price - pos.entryPrice) * pos.remainingQty;
}

export function positionValueUsd(pos: Position, price = pos.currentPrice): number {
  return price * pos.remainingQty;
}

export function pullbackFromPeakPct(pos: Position, price = pos.currentPrice): number {
  if (pos.peakPrice <= 0) return 0;
  return Math.max(0, (1 - price / pos.peakPrice) * 100);
}

/**
 * Evaluate rules for one position at a fresh price.
 * Order matters: hard exits (stop, pullback, tp2) before partial tp1.
 * Returns at most one event per evaluation — after a partial exit the next
 * patrol re-evaluates with updated state.
 */
export function evaluateRules(pos: Position, price: number, cfg: RulesConfig): RuleEvent | null {
  if (pos.closed || pos.remainingQty <= 0) return null;
  const multiple = price / pos.entryPrice;
  const pnl = (multiple - 1) * 100;
  const pullback = pullbackFromPeakPct({ ...pos, peakPrice: Math.max(pos.peakPrice, price) }, price);

  if (pnl <= -cfg.stopLossPct) {
    return {
      type: 'stoploss',
      sellFrac: 1,
      reason: `Down ${Math.abs(pnl).toFixed(1)}% from entry, past the -${cfg.stopLossPct}% stop-loss. Exit all.`,
    };
  }
  if (multiple >= cfg.tp2Multiple) {
    return {
      type: 'tp2',
      sellFrac: 1,
      reason: `Reached ${multiple.toFixed(2)}x entry (target ${cfg.tp2Multiple}x). Sell the rest and lock it in.`,
    };
  }
  // Pullback exit only arms once the position has actually been in profit,
  // otherwise every fresh position would trip it on normal noise.
  if (pos.peakPrice > pos.entryPrice * 1.2 && pullback >= cfg.pullbackPct) {
    return {
      type: 'pullback',
      sellFrac: 1,
      reason: `Fell ${pullback.toFixed(1)}% from peak, past the ${cfg.pullbackPct}% pullback line. Exit all before profit evaporates.`,
    };
  }
  if (!pos.tp1Done && multiple >= cfg.tp1Multiple) {
    return {
      type: 'tp1',
      sellFrac: cfg.tp1SellFrac,
      reason: `Reached ${multiple.toFixed(2)}x entry (target ${cfg.tp1Multiple}x). Sell ${Math.round(cfg.tp1SellFrac * 100)}% and lock profit.`,
    };
  }
  return null;
}

export interface NextTrigger {
  label: string;
  /** 0..1 progress toward the trigger. */
  progress: number;
  /** Human distance, e.g. "1.8% away". */
  distance: string;
  level: 'ok' | 'warn' | 'action';
}

/** Nearest trigger for the progress bar on each position row. */
export function nextTrigger(pos: Position, cfg: RulesConfig): NextTrigger {
  const price = pos.currentPrice;
  const multiple = price / pos.entryPrice;
  const pnl = (multiple - 1) * 100;
  const pullback = pullbackFromPeakPct(pos, price);

  const candidates: NextTrigger[] = [];

  if (!pos.tp1Done) {
    candidates.push({
      label: `Sell ${Math.round(cfg.tp1SellFrac * 100)}% at ${cfg.tp1Multiple}x`,
      progress: clamp01(multiple / cfg.tp1Multiple),
      distance: `${Math.max(0, (cfg.tp1Multiple / multiple - 1) * 100).toFixed(0)}% away`,
      level: multiple >= cfg.tp1Multiple * 0.9 ? 'warn' : 'ok',
    });
  } else {
    candidates.push({
      label: `Sell rest at ${cfg.tp2Multiple}x`,
      progress: clamp01(multiple / cfg.tp2Multiple),
      distance: `${Math.max(0, (cfg.tp2Multiple / multiple - 1) * 100).toFixed(0)}% away`,
      level: 'ok',
    });
  }

  if (pos.peakPrice > pos.entryPrice * 1.2) {
    candidates.push({
      label: `Pullback exit at -${cfg.pullbackPct}% from peak`,
      progress: clamp01(pullback / cfg.pullbackPct),
      distance: `${Math.max(0, cfg.pullbackPct - pullback).toFixed(1)}% away`,
      level: pullback >= cfg.pullbackPct * 0.8 ? 'warn' : 'ok',
    });
  }

  candidates.push({
    label: `Stop-loss at -${cfg.stopLossPct}%`,
    progress: clamp01(Math.max(0, -pnl) / cfg.stopLossPct),
    distance: `${Math.max(0, cfg.stopLossPct + pnl).toFixed(1)}% away`,
    level: pnl <= -cfg.stopLossPct * 0.8 ? 'warn' : 'ok',
  });

  // The trigger closest to firing is the one that matters.
  return candidates.sort((a, b) => b.progress - a.progress)[0];
}

export function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

/** Apply a simulated exit. Returns updated position and realised PnL. */
export function applyExit(
  pos: Position,
  price: number,
  sellFrac: number,
  feePct = 0,
  slippagePct = 0,
): { position: Position; realisedUsd: number; proceedsUsd: number } {
  const sellQty = pos.remainingQty * sellFrac;
  const effectivePrice = price * (1 - slippagePct / 100);
  const proceeds = sellQty * effectivePrice * (1 - feePct / 100);
  const costBasis = sellQty * pos.entryPrice;
  const realised = proceeds - costBasis;
  const remainingQty = pos.remainingQty - sellQty;
  return {
    position: {
      ...pos,
      remainingQty,
      lockedUsd: pos.lockedUsd + realised,
      currentPrice: price,
      peakPrice: Math.max(pos.peakPrice, price),
      tp1Done: pos.tp1Done || sellFrac < 1,
      closed: remainingQty <= pos.initialQty * 1e-9,
    },
    realisedUsd: realised,
    proceedsUsd: proceeds,
  };
}
