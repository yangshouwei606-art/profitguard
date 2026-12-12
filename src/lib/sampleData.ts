// Clearly-labelled sample data.
//
// Used only when no CoinGecko key is configured and public endpoints are
// unreachable, so the demo never breaks. The UI badges every sample value.
// Sample price history is generated deterministically (seeded) — it is NOT
// real market history and backtests on it are labelled as sample runs.

import type { Candle, Position, SafetyReport, TokenRef } from './types';
import { pick } from './i18n.ts';

export const SAMPLE_TOKENS: (TokenRef & { price: number })[] = [
  { symbol: 'BONK', name: 'Bonk', address: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', price: 0.000038 },
  { symbol: 'WIF', name: 'dogwifhat', address: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLhyxdM65zcjm', price: 3.92 },
  { symbol: 'POPCAT', name: 'Popcat', address: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr', price: 0.71 },
  { symbol: 'SOL', name: 'Solana', address: 'So11111111111111111111111111111111111111112', price: 158 },
  { symbol: 'XYZ', name: 'XYZ (risky sample)', address: 'XYZsample1111111111111111111111111111111', price: 0.0042 },
];

/** Seed paper positions matching the approved mockup story. */
export function seedPositions(): Position[] {
  const mk = (
    symbol: string,
    name: string,
    address: string,
    entryPrice: number,
    currentPrice: number,
    peakPrice: number,
    sizeUsd: number,
    extra: Partial<Position> = {},
  ): Position => {
    const initialQty = sizeUsd / entryPrice;
    return {
      id: `seed-${symbol}`,
      symbol,
      name,
      address,
      entryPrice,
      sizeUsd,
      initialQty,
      remainingQty: initialQty,
      currentPrice,
      peakPrice,
      lockedUsd: 0,
      tp1Done: false,
      closed: false,
      openedAt: Date.now() - 1000 * 60 * 60 * 24 * 6,
      source: 'sample',
      ...extra,
    };
  };
  const wif = mk('WIF', 'dogwifhat', SAMPLE_TOKENS[1].address!, 1.84, 3.92, 4.05, 300, {
    tp1Done: true,
    lockedUsd: 169,
  });
  wif.remainingQty = wif.initialQty / 2;
  return [
    // +81% floating, 18.2% off peak: pullback alert territory.
    mk('BONK', 'Bonk', SAMPLE_TOKENS[0].address!, 0.000021, 0.000038, 0.00004645, 420),
    wif,
    // -23% floating, near the -25% stop.
    mk('POPCAT', 'Popcat', SAMPLE_TOKENS[2].address!, 0.92, 0.71, 1.05, 260),
    mk('SOL', 'Solana', SAMPLE_TOKENS[3].address!, 142, 158, 165, 600),
  ];
}

// Deterministic PRNG so sample series are stable between reloads.
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Sample daily candles with a pump-then-dump shape — the exact pattern the
 * exit rules exist for. Labelled sample wherever shown.
 */
export function sampleCandles(symbol: string, days = 180): Candle[] {
  const seeds: Record<string, number> = { BONK: 11, WIF: 23, POPCAT: 37, SOL: 41, XYZ: 53 };
  const bases: Record<string, number> = { BONK: 0.000012, WIF: 0.9, POPCAT: 0.35, SOL: 95, XYZ: 0.001 };
  const rnd = mulberry32(seeds[symbol] ?? 7);
  const base = bases[symbol] ?? 1;
  const now = Math.floor(Date.now() / 1000);
  const start = now - days * 86400;
  const candles: Candle[] = [];
  let price = base;
  for (let i = 0; i < days; i++) {
    const t = i / days;
    // Drift: quiet accumulation, sharp pump around 55-70%, then bleed out.
    let drift = 0.002;
    if (t > 0.5 && t <= 0.68) drift = 0.058;
    else if (t > 0.68 && t <= 0.8) drift = -0.048;
    else if (t > 0.8) drift = -0.018;
    const shock = (rnd() - 0.5) * 0.09;
    const open = price;
    price = Math.max(price * (1 + drift + shock), base * 0.05);
    const high = Math.max(open, price) * (1 + rnd() * 0.03);
    const low = Math.min(open, price) * (1 - rnd() * 0.03);
    candles.push({
      time: start + i * 86400,
      open,
      high,
      low,
      close: price,
      volume: 1_000_000 * (0.5 + rnd() * (t > 0.5 && t < 0.75 ? 6 : 1)),
    });
  }
  return candles;
}

export function sampleSafety(symbol: string, address?: string): SafetyReport {
  if (symbol.toUpperCase() === 'XYZ') {
    return {
      symbol,
      address,
      score: 18,
      liquidityUsd: 4_200,
      checks: [
        { label: pick('Liquidity depth', '流动性深度'), status: 'fail', detail: pick('Sample: only ~$4,200 in the pool — selling would crash the price.', '样例：池内只有约 4,200 美元，卖出会明显砸低价格。') },
        { label: pick('Mint authority', '增发权限'), status: 'fail', detail: pick('Sample: mint authority still enabled — supply can be inflated.', '样例：增发权限仍未关闭，供应量可能被增加。') },
        { label: pick('Holder concentration', '持仓集中度'), status: 'warn', detail: pick('Sample: top 10 holders control 61%.', '样例：前 10 名持有人控制 61%。') },
        { label: pick('Honeypot risk', '蜜罐风险'), status: 'unknown', detail: pick('Sample: no sell simulation available.', '样例：暂无卖出模拟结果。') },
      ],
      verdict: 'block',
      source: 'sample',
    };
  }
  return {
    symbol,
    address,
    score: 82,
    liquidityUsd: 2_400_000,
    checks: [
      { label: pick('Liquidity depth', '流动性深度'), status: 'pass', detail: pick('Sample: ~$2.4M across pools.', '样例：各流动性池合计约 240 万美元。') },
      { label: pick('Mint authority', '增发权限'), status: 'pass', detail: pick('Sample: mint authority disabled.', '样例：增发权限已关闭。') },
      { label: pick('Holder concentration', '持仓集中度'), status: 'pass', detail: pick('Sample: top 10 holders under 25%.', '样例：前 10 名持有人占比低于 25%。') },
      { label: pick('Honeypot risk', '蜜罐风险'), status: 'pass', detail: pick('Sample: no risk flags found.', '样例：未发现风险标记。') },
    ],
    verdict: 'ok',
    source: 'sample',
  };
}
