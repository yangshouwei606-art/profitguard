// ProfitGuard core types.

export type DataMode = 'live' | 'public' | 'sample';

export interface TokenRef {
  symbol: string;
  name: string;
  /** Solana mint address, when known. */
  address?: string;
  /** Top DEX pool address on Solana, when known (for OHLCV). */
  poolAddress?: string;
  /** CoinGecko coin id, when known (core API prices/history). */
  coinId?: string;
}

export interface Position {
  id: string;
  symbol: string;
  name: string;
  address?: string;
  poolAddress?: string;
  coinId?: string;
  entryPrice: number;
  /** USD put in at open. */
  sizeUsd: number;
  /** Tokens still held (shrinks on partial exits). */
  remainingQty: number;
  /** Tokens bought at open. */
  initialQty: number;
  currentPrice: number;
  peakPrice: number;
  /** Realised PnL locked in by rule exits, USD. */
  lockedUsd: number;
  tp1Done: boolean;
  closed: boolean;
  openedAt: number;
  source: DataMode;
}

export interface RulesConfig {
  /** Sell a fraction when price reaches this multiple of entry. */
  tp1Multiple: number;
  /** Fraction of the position sold at tp1 (0..1). */
  tp1SellFrac: number;
  /** Sell everything remaining at this multiple of entry. */
  tp2Multiple: number;
  /** Exit all when price falls this % from the peak. */
  pullbackPct: number;
  /** Exit all when price falls this % below entry. */
  stopLossPct: number;
  /** Max share of portfolio in one position, %. */
  singleCapPct: number;
  /** Max total exposure, % of portfolio. */
  exposureCapPct: number;
  /** Paper portfolio size, USD. */
  portfolioUsd: number;
}

export const DEFAULT_RULES: RulesConfig = {
  tp1Multiple: 2,
  tp1SellFrac: 0.5,
  tp2Multiple: 4,
  pullbackPct: 20,
  stopLossPct: 25,
  singleCapPct: 30,
  exposureCapPct: 90,
  portfolioUsd: 2500,
};

export type RuleEventType = 'tp1' | 'tp2' | 'pullback' | 'stoploss';

export interface RuleEvent {
  type: RuleEventType;
  /** Fraction of remaining qty to sell (0..1). */
  sellFrac: number;
  reason: string;
}

export interface LogEntry {
  id: string;
  ts: number;
  kind: 'patrol' | 'trigger' | 'exit' | 'safety-block' | 'safety-warn' | 'add' | 'skip' | 'info';
  symbol?: string;
  price?: number;
  decision: string;
  reason: string;
  source: DataMode;
}

export interface AlertItem {
  id: string;
  ts: number;
  symbol: string;
  title: string;
  body: string;
  level: 'warn' | 'action' | 'info';
  read: boolean;
}

export interface Candle {
  time: number; // unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export interface SafetyReport {
  symbol: string;
  address?: string;
  score: number | null; // 0..100, CoinGecko GT score when available
  liquidityUsd: number | null;
  checks: { label: string; status: 'pass' | 'warn' | 'fail' | 'unknown'; detail: string }[];
  verdict: 'ok' | 'warn' | 'block';
  source: DataMode;
}
