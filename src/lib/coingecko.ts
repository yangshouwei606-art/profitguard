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
// Live-mode endpoint strategy (verified 2026-12-12 with the Analyst key):
//   Core API (pro-api.coingecko.com/api/v3) responds in <1s from the dev
//   VM: /ping, /search, /simple/price, /coins/markets,
//   /coins/{id}/market_chart, /coins/solana/contract/{address}.
//   Onchain DEX endpoints (/onchain/...) are correct per docs but were
//   extremely slow from this VM (>20s, one 58s empty response), so they
//   are attempted with a short timeout for pool/GT/holder enrichment and
//   the adapter falls back to core data — never silently to sample.
// Every result carries its source so the UI can badge it honestly.

import type { Candle, DataMode, SafetyReport, TokenRef } from './types';
import { SAMPLE_TOKENS, sampleCandles, sampleSafety } from './sampleData';
import { pick } from './i18n.ts';

const PROXY_BASE = '/api/coingecko';
const PUBLIC_BASE = 'https://api.geckoterminal.com/api/v2';
/** Onchain calls get a short leash; core API is the reliable live path. */
const ONCHAIN_TIMEOUT_MS = 5000;

/** Well-known Solana tokens: mint -> CoinGecko coin id (verified live). */
const COIN_ID_BY_MINT: Record<string, string> = {
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: 'bonk',
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLhyxdM65zcjm: 'dogwifcoin',
  '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr': 'popcat',
  So11111111111111111111111111111111111111112: 'wrapped-solana',
};
const COIN_ID_BY_SYMBOL: Record<string, string> = {
  BONK: 'bonk',
  WIF: 'dogwifcoin',
  POPCAT: 'popcat',
  SOL: 'solana',
};
const MINT_BY_SYMBOL: Record<string, string> = {
  BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  WIF: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLhyxdM65zcjm',
  POPCAT: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr',
  SOL: 'So11111111111111111111111111111111111111112',
};

export function coinIdFor(symbol?: string, address?: string): string | undefined {
  if (address && COIN_ID_BY_MINT[address]) return COIN_ID_BY_MINT[address];
  if (symbol && COIN_ID_BY_SYMBOL[symbol.toUpperCase()]) {
    return COIN_ID_BY_SYMBOL[symbol.toUpperCase()];
  }
  return undefined;
}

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
  // 1) Local proxy with an Analyst key? (Only probed on localhost — dev or
  //    preview — so the public static demo stays console-clean and keyless.)
  if (['localhost', '127.0.0.1'].includes(window.location.hostname)) {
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
  /** 24h trading volume when pool reserve is unavailable (core API). */
  volumeUsd?: number | null;
  poolName: string;
  source: DataMode;
}

function mapPoolRows(rows: any[], included: any[], mode: DataMode): PoolSearchResult[] {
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
      coinId: coinIdFor(symbol, baseAddr),
      poolAddress: a.address,
      priceUsd: a.base_token_price_usd ? Number(a.base_token_price_usd) : null,
      liquidityUsd: a.reserve_in_usd ? Number(a.reserve_in_usd) : null,
      poolName: a.name ?? symbol,
      source: mode,
    };
  });
}

async function searchPoolsOnchain(query: string, mode: DataMode): Promise<PoolSearchResult[]> {
  const url =
    `${onchainBase(mode)}/search/pools?query=${encodeURIComponent(query)}` +
    `&network=solana&include=base_token,quote_token,dex`;
  const json = await fetchJson(url, mode === 'live' ? ONCHAIN_TIMEOUT_MS : 9000);
  return mapPoolRows(json?.data ?? [], json?.included ?? [], mode);
}

/** Live fallback: CoinGecko core search + markets (fast, verified). */
async function searchCoinsCore(query: string): Promise<PoolSearchResult[]> {
  const json = await fetchJson(`${PROXY_BASE}/search?query=${encodeURIComponent(query)}`);
  const coins: any[] = (json?.coins ?? []).slice(0, 10);
  if (coins.length === 0) return [];
  const ids = coins.map((c) => c.id).join(',');
  const markets: any[] = await fetchJson(
    `${PROXY_BASE}/coins/markets?vs_currency=usd&ids=${encodeURIComponent(ids)}`,
  ).catch(() => []);
  const byId = new Map(markets.map((m) => [m.id, m]));
  return coins.map((c) => {
    const m = byId.get(c.id);
    const symbol = String(c.symbol ?? '').toUpperCase();
    return {
      symbol,
      name: c.name ?? symbol,
      address: MINT_BY_SYMBOL[symbol],
      coinId: c.id,
      priceUsd: m?.current_price ?? null,
      liquidityUsd: null,
      volumeUsd: m?.total_volume ?? null,
      poolName: `${c.name ?? symbol} (${symbol})`,
      source: 'live' as DataMode,
    };
  });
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
      coinId: coinIdFor(t.symbol, t.address),
      priceUsd: t.price,
      liquidityUsd: t.symbol === 'XYZ' ? 4_200 : 2_400_000,
      poolName: `${t.symbol} / SOL (sample)`,
      source: 'sample' as DataMode,
    }));
  }
  if (mode === 'live') {
    // Prefer real Solana DEX pools; core search is the reliable fallback.
    try {
      const rows = await searchPoolsOnchain(query, mode);
      if (rows.length > 0) return rows;
    } catch {
      /* onchain slow/unreachable — fall through to core */
    }
    return searchCoinsCore(query);
  }
  return searchPoolsOnchain(query, mode);
}

export interface TokenSnapshot {
  symbol: string;
  name: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  fdvUsd: number | null;
  marketCapUsd?: number | null;
  volumeUsd?: number | null;
  source: DataMode;
}

export async function getToken(
  address: string,
  mode: DataMode,
  symbol?: string,
  coinId?: string,
): Promise<TokenSnapshot> {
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
  if (mode === 'live') {
    const id = coinId ?? coinIdFor(symbol, address);
    if (id) {
      const markets: any[] = await fetchJson(
        `${PROXY_BASE}/coins/markets?vs_currency=usd&ids=${encodeURIComponent(id)}`,
      );
      const m = markets?.[0];
      if (m) {
        return {
          symbol: String(m.symbol ?? symbol ?? 'UNKNOWN').toUpperCase(),
          name: m.name ?? symbol ?? 'Unknown token',
          priceUsd: m.current_price ?? null,
          liquidityUsd: null,
          fdvUsd: m.fully_diluted_valuation ?? null,
          marketCapUsd: m.market_cap ?? null,
          volumeUsd: m.total_volume ?? null,
          source: 'live',
        };
      }
    }
    // Unknown coin id: resolve by Solana contract address, then retry once.
    if (address && !id) {
      const detail = await fetchJson(`${PROXY_BASE}/coins/solana/contract/${address}`).catch(
        () => null,
      );
      if (detail?.id) return getToken(address, mode, symbol, detail.id);
    }
    // Last resort: onchain token data (short timeout).
    const json = await fetchJson(
      `${onchainBase(mode)}/networks/solana/tokens/${address}`,
      ONCHAIN_TIMEOUT_MS,
    );
    const a = json?.data?.attributes ?? {};
    return {
      symbol: a.symbol ?? symbol ?? 'UNKNOWN',
      name: a.name ?? a.symbol ?? 'Unknown token',
      priceUsd: a.price_usd ? Number(a.price_usd) : null,
      liquidityUsd: a.total_reserve_in_usd ? Number(a.total_reserve_in_usd) : null,
      fdvUsd: a.fdv_usd ? Number(a.fdv_usd) : null,
      source: mode,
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
    mode === 'live' ? ONCHAIN_TIMEOUT_MS : 9000,
  );
  const first = json?.data?.[0];
  return first?.attributes?.address ?? null;
}

export async function getOhlcv(
  token: TokenRef,
  mode: DataMode,
  days = 180,
): Promise<{ candles: Candle[]; source: DataMode }> {
  if (mode === 'sample') {
    return { candles: sampleCandles(token.symbol, days), source: 'sample' };
  }
  if (mode === 'live') {
    const id = token.coinId ?? coinIdFor(token.symbol, token.address);
    if (id) {
      // Daily closes + volumes from market_chart (verified live).
      const json = await fetchJson(
        `${PROXY_BASE}/coins/${encodeURIComponent(id)}/market_chart?vs_currency=usd&days=${days}`,
      );
      const prices: [number, number][] = json?.prices ?? [];
      const volumes: [number, number][] = json?.total_volumes ?? [];
      const volByDay = new Map(volumes.map(([ts, v]) => [Math.floor(ts / 86400000), v]));
      const candles: Candle[] = prices.map(([ts, close], i) => {
        const open = i > 0 ? prices[i - 1][1] : close;
        return {
          time: Math.floor(ts / 1000),
          open,
          high: Math.max(open, close),
          low: Math.min(open, close),
          close,
          volume: volByDay.get(Math.floor(ts / 86400000)),
        };
      });
      if (candles.length >= 2) return { candles, source: 'live' };
    }
    if (!token.address) return { candles: sampleCandles(token.symbol, days), source: 'sample' };
  }
  // Onchain OHLCV (public mode, or live token without a coin id).
  try {
    const pool = token.poolAddress ?? (token.address ? await getTopPool(token.address, mode) : null);
    if (!pool) return { candles: sampleCandles(token.symbol, days), source: 'sample' };
    const url = `${onchainBase(mode)}/networks/solana/pools/${pool}/ohlcv/day?aggregate=1&limit=${days}&currency=usd`;
    const json = await fetchJson(url, mode === 'live' ? ONCHAIN_TIMEOUT_MS : 9000);
    const list: number[][] = json?.data?.attributes?.ohlcv_list ?? [];
    const candles: Candle[] = list
      .map(([ts, o, h, l, c, v]) => ({ time: ts, open: o, high: h, low: l, close: c, volume: v }))
      .sort((a, b) => a.time - b.time);
    if (candles.length < 2) {
      return { candles: sampleCandles(token.symbol, days), source: 'sample' };
    }
    return { candles, source: mode };
  } catch {
    return { candles: sampleCandles(token.symbol, days), source: 'sample' };
  }
}

export async function getSafety(
  symbol: string,
  address: string | undefined,
  mode: DataMode,
  coinId?: string,
): Promise<SafetyReport> {
  if (mode === 'sample' || (!address && !coinId && !coinIdFor(symbol))) {
    return sampleSafety(symbol, address);
  }

  // Onchain enrichment (GT score, holder concentration, pool reserve) —
  // short timeout; absence is reported as unknown, never guessed.
  const onchain = address
    ? Promise.all([
        fetchJson(
          `${onchainBase(mode)}/networks/solana/tokens/${address}/info`,
          mode === 'live' ? ONCHAIN_TIMEOUT_MS : 9000,
        ).catch(() => null),
        fetchJson(
          `${onchainBase(mode)}/networks/solana/tokens/${address}`,
          mode === 'live' ? ONCHAIN_TIMEOUT_MS : 9000,
        ).catch(() => null),
      ])
    : Promise.resolve([null, null] as const);
  const core =
    mode === 'live'
      ? getToken(address ?? '', mode, symbol, coinId).catch(() => null)
      : Promise.resolve(null);
  const [[info, tokenJson], snap] = await Promise.all([onchain, core]);

  const ia = info?.data?.attributes ?? {};
  const ta = tokenJson?.data?.attributes ?? {};
  const score: number | null =
    typeof ia.gt_score === 'number' ? Math.round(ia.gt_score) : null;
  const reserve: number | null =
    ta.total_reserve_in_usd != null ? Number(ta.total_reserve_in_usd) : null;
  const top10: number | null =
    ia.holders?.distribution_percentage?.top_10 != null
      ? Number(ia.holders.distribution_percentage.top_10)
      : null;
  const volume = snap?.volumeUsd ?? null;
  const marketCap = snap?.marketCapUsd ?? null;

  const checks: SafetyReport['checks'] = [
    reserve != null
      ? {
          label: pick('Liquidity depth', '流动性深度'),
          status: reserve < 10_000 ? 'fail' : reserve < 100_000 ? 'warn' : 'pass',
          detail: pick(`~$${Math.round(reserve).toLocaleString()} across Solana pools (CoinGecko onchain data).`, `Solana 各流动性池合计约 $${Math.round(reserve).toLocaleString()}（CoinGecko 链上数据）。`),
        }
      : {
          label: pick('Trading activity', '交易活跃度'),
          status: volume == null ? 'unknown' : volume < 10_000 ? 'fail' : volume < 100_000 ? 'warn' : 'pass',
          detail:
            volume == null
              ? pick('CoinGecko returned no liquidity or volume data.', 'CoinGecko 未返回流动性或成交量数据。')
              : pick(`24h volume ~$${Math.round(volume).toLocaleString()} (CoinGecko live data; onchain pool reserve not returned).`, `24 小时成交量约 $${Math.round(volume).toLocaleString()}（CoinGecko 实时数据；链上池储备暂未返回）。`),
        },
    score != null
      ? {
          label: pick('CoinGecko GT score', 'CoinGecko GT 评分'),
          status: score < 30 ? 'fail' : score < 55 ? 'warn' : 'pass',
          detail: pick(`GT score ${score}/100 — pools, trading, age, info completeness and holder quality.`, `GT 评分 ${score}/100，综合流动性池、交易、创建时间、信息完整度和持有人质量。`),
        }
      : {
          label: pick('Market cap', '市值规模'),
          status:
            marketCap == null ? 'unknown' : marketCap < 1_000_000 ? 'fail' : marketCap < 10_000_000 ? 'warn' : 'pass',
          detail:
            marketCap == null
              ? pick('No GT score or market-cap data for this token yet.', '该代币暂无 GT 评分或市值数据。')
              : pick(`Market cap ~$${Math.round(marketCap).toLocaleString()} (CoinGecko live data; GT score not returned).`, `市值约 $${Math.round(marketCap).toLocaleString()}（CoinGecko 实时数据；GT 评分暂未返回）。`),
        },
    {
      label: pick('Holder concentration', '持仓集中度'),
      status: top10 == null ? 'unknown' : top10 > 60 ? 'fail' : top10 > 40 ? 'warn' : 'pass',
      detail:
        top10 == null
          ? pick('Onchain API returned no holder distribution — concentration unknown.', '链上接口未返回持仓分布，无法判断集中度。')
          : pick(`Top 10 holders control ${top10.toFixed(1)}% of supply.`, `前 10 名持有人控制总供应量的 ${top10.toFixed(1)}%。`),
    },
    {
      label: pick('Mint / freeze authority', '增发 / 冻结权限'),
      status: 'unknown',
      detail: pick('Not provided by this API — verify in a Solana explorer before risking real funds.', '当前接口未提供此项；涉及真实资金前，请在 Solana 浏览器中再次核对。'),
    },
  ];

  const verdict: SafetyReport['verdict'] = checks.some((c) => c.status === 'fail')
    ? 'block'
    : checks.some((c) => c.status === 'warn')
      ? 'warn'
      : 'ok';
  return { symbol, address, score, liquidityUsd: reserve, checks, verdict, source: mode };
}
