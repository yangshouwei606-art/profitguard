// Logic tests for the rules engine and backtester.
// Run: npm run test:logic   (Node type-stripping, no test framework needed)

import { applyExit, evaluateRules, nextTrigger } from '../src/lib/rules.ts';
import { runBacktest } from '../src/lib/backtest.ts';
import { sampleCandles, seedPositions } from '../src/lib/sampleData.ts';
import { DEFAULT_RULES, type Position } from '../src/lib/types.ts';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, extra = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.log(`FAIL  ${name} ${extra}`); }
}

const base: Position = {
  id: 't', symbol: 'TEST', name: 'Test', entryPrice: 1, sizeUsd: 100,
  initialQty: 100, remainingQty: 100, currentPrice: 1, peakPrice: 1,
  lockedUsd: 0, tp1Done: false, closed: false, openedAt: 0, source: 'sample',
};
const cfg = DEFAULT_RULES;

console.log('rules engine');
check('no trigger at +10%', evaluateRules({ ...base, peakPrice: 1.1 }, 1.1, cfg) === null);
const tp1 = evaluateRules({ ...base, peakPrice: 2.05 }, 2.05, cfg);
check('tp1 fires at 2x', tp1?.type === 'tp1' && tp1.sellFrac === 0.5, JSON.stringify(tp1));
const tp2 = evaluateRules({ ...base, peakPrice: 4.2, tp1Done: true }, 4.2, cfg);
check('tp2 fires at 4x, sells all', tp2?.type === 'tp2' && tp2.sellFrac === 1);
const pull = evaluateRules({ ...base, peakPrice: 3, tp1Done: true }, 2.35, cfg);
check('pullback fires -21.7% from peak', pull?.type === 'pullback', JSON.stringify(pull));
check(
  'pullback not armed before +20% peak',
  evaluateRules({ ...base, peakPrice: 1.15 }, 0.9, cfg) === null,
);
const stop = evaluateRules({ ...base, peakPrice: 1.05 }, 0.74, cfg);
check('stop-loss fires at -26%', stop?.type === 'stoploss');
check(
  'stop-loss beats pullback',
  evaluateRules({ ...base, peakPrice: 3, tp1Done: true }, 0.7, cfg)?.type === 'stoploss',
);

console.log('applyExit accounting');
const exit = applyExit({ ...base, peakPrice: 2 }, 2, 0.5);
check('sell half at 2x locks +$50', Math.abs(exit.realisedUsd - 50) < 1e-9, String(exit.realisedUsd));
check('remaining qty halves', exit.position.remainingQty === 50);
check('tp1 marked done', exit.position.tp1Done === true);
const exitFees = applyExit(base, 2, 1, 0.25, 0.5);
check('fees+slippage reduce proceeds', exitFees.proceedsUsd < 200 && exitFees.proceedsUsd > 195);

console.log('nextTrigger');
const near = nextTrigger({ ...base, currentPrice: 0.000038 / 0.000021, entryPrice: 1, peakPrice: 2.21 }, cfg);
check('nearest trigger is the closest one', near.progress > 0.8, JSON.stringify(near));

console.log('backtester');
const candles = sampleCandles('WIF', 180);
const res = runBacktest(candles, cfg, 1000, 0.25, 0.5);
check('equity curves cover all candles', res.equityRules.length === 180 && res.equityHold.length === 180);
check('rules beat hold on pump-dump sample', res.returnRulesPct > res.returnHoldPct,
  `rules ${res.returnRulesPct.toFixed(1)}% vs hold ${res.returnHoldPct.toFixed(1)}%`);
check('trades recorded', res.trades.length >= 1, `${res.trades.length} trades`);
const noFee = runBacktest(candles, cfg, 1000, 0, 0);
check('fees reduce final value', noFee.finalRulesUsd >= res.finalRulesUsd);
const flat = runBacktest(
  Array.from({ length: 30 }, (_, i) => ({ time: i * 86400, open: 1, high: 1, low: 1, close: 1 })),
  cfg, 1000, 0, 0,
);
check('flat series: no trades, no return', flat.trades.length === 0 && Math.abs(flat.returnRulesPct) < 1e-9);

console.log('seed positions');
const seeds = seedPositions();
check('four seed positions', seeds.length === 4);
check('WIF seed already locked profit', seeds.find((s) => s.symbol === 'WIF')!.lockedUsd === 169);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
