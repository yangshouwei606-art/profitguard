// CoinGecko data adapter — the core data layer.
//
// Three modes, in order of preference:
//   live   — CoinGecko Analyst API via the local key proxy
//            (server/proxy.mjs holds COINGECKO_API_KEY server-side;
//            the key never ships in the client bundle).
//   public — CoinGecko's public onchain API (GeckoTerminal), no key,
//            rate-limited but real Solana DEX data.
//   sample — clearly-labelled sample data so the demo never breaks.
//
// Every result carries its source so the UI can badge it honestly.

import type { Candle, DataMode, SafetyReport, TokenRef } from './types';
import { SAMPLE_TOKENS, sampleCandles, sampleSafety } from './sampleData';

const PROXY_BASE = '/api/coingecko';
const PUBLIC_BASE = 'https://api.geckoterminal.com/api/v2';

let cachedMode: DataMode | null = null;

async function fetchJson(url: string, timeoutMs = 9000): Promise<any> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function detectMode(force = false): Promise<DataMode> {
  if (cachedMode && !force) return cachedMode;
  // 1) Local proxy with an Analyst key? (Only probed in local dev, so the
  //    public static demo stays console-clean.)
  if (import.meta.env.DEV && ['localhost', '127.0.0.1'].includes(window.location.hostname)) {
    try {
      const status = await fetchJson(`${PROXY_BASE}/__status`, 2500);
      if (status?.hasKey) return (cachedMode = 'live');
    } catch {
      /* proxy not running — fine */
    }
  }
  // 2) Public onchain API reachable?
  try {
    await fetchJson(`${PUBLIC_BASE}/networks/solana/trending_pools?page=1`, 6000);
    return (cachedMode = 'public');
  } catch {
    /* offline or rate-limited */
  }
  return (cachedMode = 'sample');
}

function onchainBase(mode: DataMode): string {
  // Live: pro API onchain endpoints through the proxy.
  // Public: GeckoTerminal public API (same response shapes).
  return mode === 'live' ? `${PROXY_BASE}/onchain` : PUBLIC_BASE;
}

export interface PoolSearchResult extends TokenRef {
  priceUsd: number | null;
  liquidityUsd: number | null;
  poolName: string;
  source: DataMode;
}

export async function searchPools(query: string, mode: DataMode): Promise<PoolSearchResult[]> {
  if (mode === 'sample') {
    const q = query.trim().toLowerCase();
    return SAMPLE_TOKENS.filter(
      (t) => !q || t.symbol.toLowerCase().includes(q) || t.name.toLowerCase().includes(q),
    ).map((t) => ({
      symbol: t.symbol,
      name: t.name,
      address: t.address,
      priceUsd: t.price,
      liquidityUsd: t.symbol === 'XYZ' ? 4_200 : 2_400_000,
      poolName: `${t.symbol} / SOL (sample)`,
      source: 'sample' as DataMode,
    }));
  }
  const url = `${onchainBase(mode)}/search/pools?query=${encodeURIComponent(query)}&network=solana`;
  const json = await fetchJson(url);
  const rows: any[] = json?.data ?? [];
  const included: any[] = json?.included ?? [];
  const tokenById = new Map(included.map((i) => [i.id, i]));
  return rows.slice(0, 12).map((row) => {
    const a = row.attributes ?? {};
    const baseRel = row.relationships?.base_token?.data;
    const baseToken = baseRel ? tokenById.get(baseRel.id) : undefined;
    const baseAddr: string | undefined =
      baseToken?.attributes?.address ?? (baseRel?.id?.split('_').slice(1).join('_') || undefined);
    const symbol = (a.name ?? '').split('/')[0]?.trim() || 'UNKNOWN';
    return {
      symbol,
      name: a.name ?? symbol,
      address: baseAddr,
      poolAddress: a.address,
      priceUsd: a.base_token_price_usd ? Number(a.base_token_price_usd) : null,
      liquidityUsd: a.reserve_in_usd ? Number(a.reserve_in_usd) : null,
      poolName: a.name ?? symbol,
      source: mode,
    };
  });
}

export interface TokenSnapshot {
  symbol: string;
  name: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  fdvUsd: number | null;
  source: DataMode;
}

export async function getToken(address: string, mode: DataMode): Promise<TokenSnapshot> {
  if (mode === 'sample') {
    const t = SAMPLE_TOKENS.find((x) => x.address === address);
    return {
      symbol: t?.symbol ?? 'UNKNOWN',
      name: t?.name ?? 'Unknown token',
      priceUsd: t?.price ?? null,
      liquidityUsd: t?.symbol === 'XYZ' ? 4_200 : 2_400_000,
      fdvUsd: null,
      source: 'sample',
    };
  }
  const json = await fetchJson(`${onchainBase(mode)}/networks/solana/tokens/${address}`);
  const a = json?.data?.attributes ?? {};
  return {
    symbol: a.symbol ?? 'UNKNOWN',
    name: a.name ?? a.symbol ?? 'Unknown token',
    priceUsd: a.price_usd ? Number(a.price_usd) : null,
    liquidityUsd: a.total_reserve_in_usd ? Number(a.total_reserve_in_usd) : null,
    fdvUsd: a.fdv_usd ? Number(a.fdv_usd) : null,
    source: mode,
  };
}

export async function getTopPool(address: string, mode: DataMode): Promise<string | null> {
  if (mode === 'sample') return null;
  const json = await fetchJson(
    `${onchainBase(mode)}/networks/solana/tokens/${address}/pools?page=1`,
  );
  const first = json?.data?.[0];
  return first?.attributes?.address ?? null;
}

export async function getOhlcv(
  token: TokenRef,
  mode: DataMode,
  days = 180,
): Promise<{ candles: Candle[]; source: DataMode }> {
  if (mode === 'sample' || !token.address) {
    return { candles: sampleCandles(token.symbol, days), source: 'sample' };
  }
  const pool = token.poolAddress ?? (await getTopPool(token.address, mode));
  if (!pool) return { candles: sampleCandles(token.symbol, days), source: 'sample' };
  const url = `${onchainBase(mode)}/networks/solana/pools/${pool}/ohlcv/day?aggregate=1&limit=${days}&currency=usd`;
  const json = await fetchJson(url);
  const list: number[][] = json?.data?.attributes?.ohlcv_list ?? [];
  const candles: Candle[] = list
    .map(([ts, o, h, l, c, v]) => ({ time: ts, open: o, high: h, low: l, close: c, volume: v }))
    .sort((a, b) => a.time - b.time);
  if (candles.length < 2) {
    return { candles: sampleCandles(token.symbol, days), source: 'sample' };
  }
  return { candles, source: mode };
}

export async function getSafety(
  symbol: string,
  address: string | undefined,
  mode: DataMode,
): Promise<SafetyReport> {
  if (mode === 'sample' || !address) return sampleSafety(symbol, address);

  const [token, info] = await Promise.all([
    getToken(address, mode).catch(() => null),
    fetchJson(`${onchainBase(mode)}/networks/solana/tokens/${address}/info`).catch(() => null),
  ]);
  const ia = info?.data?.attributes ?? {};
  const score: number | null = typeof ia.gt_score === 'number' ? ia.gt_score : null;
  const liquidity = token?.liquidityUsd ?? null;
  const top10: number | null =
    ia.holders?.distribution_percentage?.top_10 != null
      ? Number(ia.holders.distribution_percentage.top_10)
      : null;

  const checks: SafetyReport['checks'] = [
    {
      label: 'Liquidity depth',
      status: liquidity == null ? 'unknown' : liquidity < 10_000 ? 'fail' : liquidity < 100_000 ? 'warn' : 'pass',
      detail:
        liquidity == null
          ? 'No reserve data returned by CoinGecko.'
          : `$${Math.round(liquidity).toLocaleString()} across Solana pools (CoinGecko onchain).`,
    },
    {
      label: 'CoinGecko GT score',
      status: score == null ? 'unknown' : score < 30 ? 'fail' : score < 55 ? 'warn' : 'pass',
      detail:
        score == null
          ? 'No GT score for this token yet.'
          : `GT score ${score}/100 — pool, transaction, creation, info and holder quality.`,
    },
    {
      label: 'Holder concentration',
      status: top10 == null ? 'unknown' : top10 > 60 ? 'fail' : top10 > 40 ? 'warn' : 'pass',
      detail:
        top10 == null
          ? 'Holder distribution not returned for this token.'
          : `Top 10 holders control ${top10.toFixed(1)}% of supply.`,
    },
    {
      label: 'Mint / freeze authority',
      status: 'unknown',
      detail: 'Not exposed by this endpoint; verify on a Solana explorer before real money.',
    },
  ];

  const verdict: SafetyReport['verdict'] = checks.some((c) => c.status === 'fail')
    ? 'block'
    : checks.some((c) => c.status === 'warn')
      ? 'warn'
      : 'ok';
  return { symbol, address, score, liquidityUsd: liquidity, checks, verdict, source: mode };
}
