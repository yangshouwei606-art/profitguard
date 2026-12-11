# ProfitGuard — build notes (2026-12-12)

## Stack and why

Vite + React + TypeScript; lightweight-charts (TradingView, Apache-2.0) for the
backtest equity chart; a dependency-free Node proxy for the API key. Chosen for
build speed and reliability inside a 4-day window. Per the user's standing
workflow, commodity parts use established open-source libraries; all product
code (rules engine, backtester, adapter, UI) is original, written now — not a
reskinned template.

## What works (verified)

- `npm run test:logic` — 19/19 checks: TP1/TP2/pullback/stop-loss triggers,
  evaluation order, pullback arming, exit accounting with fees/slippage,
  backtest rules-beat-hold on the sample pump-dump, flat-series sanity.
- `npm run build` — clean TypeScript + Vite production build.
- Browser click-through (`scripts/verify.mjs`, Playwright + headless Chromium)
  against `npm run preview`: dashboard tiles/positions/rings render; stress
  test (-6%, sample mode) fires real rule exits (BONK pullback exit, POPCAT
  stop-loss) with alerts and log entries; add-position search runs the safety
  check and XYZ is BLOCKED with reasons logged; backtester runs, charts
  (rules vs hold), metrics + trades + assumptions render; rules save; decision
  log shows patrol/hold/block entries with JSONL export; alerts view renders;
  mobile layout (390px) renders. Screenshots in `docs/`.
- Key proxy (`server/proxy.mjs`): `__status` reports key presence; forwarding
  to `pro-api.coingecko.com` verified with an invalid key (upstream 401),
  proving the request path and header wiring. Key is read from `.env` only,
  never bundled, `.env` gitignored.
- **Live Analyst mode verified 2026-12-12** (key arrived by email, stored only
  in `.env`, mode 600): `/ping`, `/search`, `/simple/price`, `/coins/markets`,
  `/coins/{id}/market_chart`, `/coins/{id}/ohlc`,
  `/coins/solana/contract/{address}` all return real data in <1s
  (SOL $56.19, WIF $0.115, BONK $0.00000187, POPCAT $0.0250 at check time).
  Onchain endpoints are correct per docs but were extremely slow from this VM
  via curl (>20s timeouts, one 58s empty `token_price`); in the browser they
  did respond: pool search returned real Solana pools and the safety check
  BLOCKED XYZHub (reserve ~$3.3k, GT 46, top-10 holders 67.4%). Adapter
  therefore tries onchain with a 5s timeout and falls back to core API.
  Seed paper positions rebase proportionally on first live price (logged),
  so the paper story starts from today's real prices.
  Real WIF 180-day backtest: rules +22.0% vs buy-and-hold -30.4%.
- **UI update 2026-12-12**: Chinese-first labels (English subtitles),
  drag-to-reorder dashboard panels (pointer events, mouse+touch, keyboard
  arrows, persisted order, reset button), collapsible panels (persisted,
  secondary panels collapsed by default), responsive single-column stacking
  at 390px with no horizontal overflow (asserted in verify script),
  simplified density. Screenshots recaptured in live mode.

## Data modes and fallbacks

1. **live** — Analyst key via local proxy (`npm run proxy` + `npm run dev`,
   or `npm run preview` on localhost). Verified with the real key 2026-12-12
   (see above). Core API is the reliable path; onchain is enrichment with a
   short timeout.
2. **public** — CoinGecko public onchain API (GeckoTerminal), no key. Code
   path written against the documented response shapes, but NOT verified from
   this VM: outbound fetch to api.geckoterminal.com failed here
   (ERR_TUNNEL_CONNECTION_FAILED through the VM network), so the app fell back
   to sample mode during verification. On a normal connection it should work;
   first real check should happen when the key arrives or from the user's Mac.
3. **sample** — deterministic simulated tokens/history, badged everywhere,
   with a banner. Fully verified end-to-end.

Seed token mint addresses (BONK/WIF/POPCAT/wrapped SOL) were verified live
via `/coins/solana/contract/{address}` on 2026-12-12; coin ids are
bonk / dogwifcoin / popcat / wrapped-solana.

## Known limitations

- Patrol/alerts run while the app is open (15-min interval + on load); no
  server-side scheduler or Telegram push yet.
- Safety check: mint/freeze authority and honeypot simulation are not exposed
  by the endpoints used; shown as "unknown", never guessed.
- Backtest decisions on daily closes only; intraday wicks not modelled.
- Wallet token balances are listed but not auto-mapped to guarded positions.
- One console error remains in this VM only: the public-API probe failing
  through the VM tunnel. The app handles it (sample fallback); on normal
  networks the probe succeeds or the static demo simply uses sample data.

## Remaining before submission (deadline 2026-12-15 23:59 UTC)

1. ~~CoinGecko key arrival → verify live mode~~ DONE 2026-12-12.
2. Deploy static demo (any static host; sample/public mode needs no key) and
   get the public URL.
3. Push to a public GitHub repo (needs the user's GitHub login — `gh` is not
   authenticated on this machine). Repo is git-initialized and committed
   locally under 杨守威 <yangshouwei606@gmail.com>.
4. Record ≤3-minute demo video (story: floating profit evaporates → rules
   lock it; show stress test firing exits, safety block, backtest comparison).
5. Submit on Superteam Earn with demo link, repo, video; share progress on X
   tagging @coingecko_api and @superteam.

## Run locally

```bash
cd ~/workspace/profitguard
npm install
npm run dev                 # sample/public mode, http://localhost:5173

# live Analyst data:
cp .env.example .env        # add COINGECKO_API_KEY
npm run proxy               # terminal 1
npm run dev                 # terminal 2

npm run test:logic          # unit tests
npm run build && npm run preview   # production build check
```
