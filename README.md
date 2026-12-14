# ProfitGuard 守盈哨兵

**Floating profit keeps evaporating because nobody watches the exit. ProfitGuard watches it for you.**

ProfitGuard is a Solana position risk sentinel and exit-rules backtester. It was
built for the Superteam Earn × CoinGecko "Long Tail" hackathon (Trading &
Financial Markets track) by a trader whose real problem is simple: positions go
up, no exit was planned, the profit round-trips back to zero. ProfitGuard makes
you decide the exit while you are calm, then enforces it every 15 minutes.

Paper trading is the default. ProfitGuard never trades real money and never
requests a wallet signature or transaction.

**Live demo:** https://yangshouwei606-art.github.io/profitguard/
(keyless — CoinGecko public onchain data, with clearly-labelled sample
fallback; English UI by default, 中文 toggle in the header)

![Dashboard](docs/screenshot-en-dashboard.png)

## Features

1. **Positions dashboard 仓位看板** — paper positions with live PnL, locked vs
   floating profit tiles, a plain-number risk panel (exposure vs cap, locked
   profit, floating PnL with nearest exit trigger), worst-case tile, and a
   per-position progress bar showing distance to the next exit trigger.
2. **Exit-rules engine 规则引擎** — sell a fraction at 2x, sell the rest at 4x,
   exit everything on a 20% pullback from peak (protects profit), stop out
   25% below entry (protects principal), plus
   single-position and total-exposure caps. All thresholds configurable;
   evaluation order is stop → TP2 → pullback → TP1, and the pullback exit only
   arms after price has been +20% above entry.
3. **Backtester 回测器** — the same rules vs buy-and-hold on real historical
   daily prices from CoinGecko, with fee and slippage assumptions shown
   next to the results, a trade-by-trade table, and max-drawdown comparison.
   Buy-and-hold pays the same exit cost, so the comparison is fair.
4. **Token safety check 安全检查** — before any position is added: liquidity
   depth, CoinGecko GT score and holder concentration. A BLOCK verdict stops
   the add (a paper-only override exists and is logged).
5. **Decision log 决策日志** — every patrol evaluation, trigger, exit, block
   and skip is recorded with timestamp, price, decision and reason — including
   holds and rejections, not just wins. Exportable as JSONL.
6. **Patrol + alerts 定时巡检与警报** — re-checks every 15 minutes while open
   (and on load), alert center with 30-minute per-token cooldown, optional
   browser notifications.

Plus **read-only wallet connect**: Phantom via `window.solana`, showing address,
SOL balance and token accounts over public RPC. No signing, ever.

The dashboard is **drag-to-reorder and collapsible** (order and collapsed state
persist in localStorage, with a reset-layout button), stacks vertically on
mobile with no horizontal overflow, and is **bilingual**: English by default
for submission, with a 中文 toggle in the header (persisted in localStorage).

![Backtester](docs/screenshot-backtest.png)
![Mobile](docs/screenshot-en-mobile.png)

## Quick start

```bash
npm install
npm run dev          # http://localhost:5173 — runs immediately on public/sample data
```

### With a CoinGecko Analyst key (live data)

The key is held server-side by a tiny local proxy so it never ships in the
client bundle and is never committed:

```bash
cp .env.example .env   # put COINGECKO_API_KEY=... in .env
npm run proxy          # terminal 1: key proxy on :8787
npm run dev            # terminal 2: app on :5173 (proxies /api/coingecko)
```

### Production build (static demo)

```bash
npm run build
npm run preview
```

The static build runs without any key: it tries CoinGecko's public onchain API
first, then falls back to clearly-labelled sample data, so the demo never
breaks. Sample values are badged in the UI wherever they appear.

### Tests & verification

```bash
npm run test:logic   # rules-engine + backtester unit tests (19 checks)
node scripts/verify.mjs   # browser click-through of all six features + screenshots
```

## How CoinGecko API is used

CoinGecko data is the core of the product — every number on screen comes from
it (or is badged as sample). Live mode (Analyst key via the local proxy) was
verified end-to-end on 2026-12-12:

- **Core prices & markets** (`/coins/markets`, `/simple/price`) — live USD
  price, market cap, 24h volume and FDV for position valuation and patrols.
- **Search** (`/search`) — finding tokens to add or safety-check, with the
  onchain pool search below tried first.
- **Historical daily prices** (`/coins/{id}/market_chart`) — 180-day backtest
  series (e.g. WIF: rules +20.1% vs buy-and-hold -32.8% on real data).
- **Contract lookup** (`/coins/solana/contract/{address}`) — resolving a
  Solana mint to its CoinGecko coin id.
- **Onchain pool search** (`/onchain/search/pools?network=solana`) — real
  Solana DEX pools with reserve liquidity.
- **Onchain token data + info** (`/onchain/networks/solana/tokens/{address}`
  and `.../info`) — total reserve, GT score and holder concentration for the
  safety gate (a live XYZHub check was BLOCKED: $3.3k reserve, top-10 holders
  67.4%).
- **Onchain OHLCV** (`.../pools/{pool}/ohlcv/day`) — pool candles where a pool
  address is known.
- Analyst-plan access goes through the local proxy with the
  `x-cg-pro-api-key` header against `pro-api.coingecko.com`; the key lives only
  in `.env` (gitignored) and never ships in the client bundle. Onchain calls
  carry a short timeout with core-API fallback, because onchain latency from
  some networks is very high; without a key the app uses CoinGecko's public
  GeckoTerminal API, then clearly-labelled sample data.
- Attribution: "Data by CoinGecko" in the app footer.

## How Solana is used

- **Solana onchain market data** for every token, pool, price and candle above
  (network `solana` throughout).
- **Read-only wallet connect** via Phantom (`window.solana`): public key, SOL
  balance (`getBalance`) and SPL token accounts (`getTokenAccountsByOwner`)
  over public Solana RPC. Display only — no signatures, no transactions.
- Positions are paper positions denominated in USD against Solana DEX prices;
  the exit rules are designed for Solana memecoin volatility (fast pumps,
  faster round-trips).

## Project layout

```
src/lib/coingecko.ts   Data adapter: live (Analyst via proxy) → public → sample
src/lib/rules.ts       Exit-rules engine (pure, unit-tested)
src/lib/backtest.ts    Rules vs buy-and-hold simulator (fees/slippage explicit)
src/lib/sampleData.ts  Clearly-labelled sample tokens/history (demo fallback)
src/lib/wallet.ts      Read-only Phantom connect + public RPC reads
src/lib/i18n.ts        English-default / 中文 toggle copy picker
src/App.tsx            UI: glass tiles, risk numbers, dock, six feature views
server/proxy.mjs       Local key proxy (holds COINGECKO_API_KEY server-side)
scripts/               Logic tests + browser verification
```

Stack: Vite + React + TypeScript, lightweight-charts (TradingView) for the
backtest equity chart. All product code was written during the hackathon
(December 2026); libraries are standard open-source components, not a template.

## Honesty notes

- Sample data is simulated and badged; backtests on it are labelled sample runs.
- Backtest decisions use candle closes; fees/slippage are assumptions shown
  next to results. Past simulation is not a promise of future results.
- Safety checks surface what the API exposes; mint/freeze authority is marked
  "unknown" rather than guessed.
