import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Chart from './components/Chart';
import {
  detectMode,
  getOhlcv,
  getSafety,
  getToken,
  searchPools,
  type PoolSearchResult,
} from './lib/coingecko';
import { SAMPLE_TOKENS, seedPositions } from './lib/sampleData';
import {
  applyExit,
  evaluateRules,
  floatingUsd,
  nextTrigger,
  pnlPct,
  positionValueUsd,
  pullbackFromPeakPct,
} from './lib/rules';
import { runBacktest, type BacktestResult } from './lib/backtest';
import { connectWalletReadOnly, hasWallet, shortAddress, type WalletState } from './lib/wallet';
import {
  DEFAULT_RULES,
  type AlertItem,
  type DataMode,
  type LogEntry,
  type Position,
  type RulesConfig,
  type SafetyReport,
} from './lib/types';

type View = 'dashboard' | 'rules' | 'backtest' | 'safety' | 'log' | 'alerts';

const PATROL_MS = 15 * 60 * 1000;
const ALERT_COOLDOWN_MS = 30 * 60 * 1000;

const uid = () => Math.random().toString(36).slice(2, 10);
const fmtUsd = (n: number) =>
  `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString(undefined, { maximumFractionDigits: Math.abs(n) < 10 ? 2 : 0 })}`;
const fmtSignedUsd = (n: number) => `${n >= 0 ? '+' : '-'}${fmtUsd(Math.abs(n)).replace('-', '')}`;
const fmtPct = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`;
function fmtPrice(p: number): string {
  if (p >= 100) return `$${p.toFixed(2)}`;
  if (p >= 1) return `$${p.toFixed(3)}`;
  if (p >= 0.01) return `$${p.toFixed(4)}`;
  return `$${p.toPrecision(3)}`;
}
const fmtTime = (ts: number) =>
  new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function load<T>(key: string, fallback: () => T): T {
  try {
    const raw = localStorage.getItem(`profitguard:${key}`);
    if (raw) return JSON.parse(raw) as T;
  } catch { /* corrupted storage — reseed */ }
  return fallback();
}
function save(key: string, value: unknown) {
  try { localStorage.setItem(`profitguard:${key}`, JSON.stringify(value)); } catch { /* quota */ }
}

const ICONS: Record<View, React.ReactNode> = {
  dashboard: (<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="4" /></svg>),
  rules: (<svg viewBox="0 0 24 24"><path d="M5 8h14M5 16h14" /><circle cx="9" cy="8" r="2.4" /><circle cx="15" cy="16" r="2.4" /></svg>),
  backtest: (<svg viewBox="0 0 24 24"><path d="M4 20V10M10 20V4M16 20v-8" /></svg>),
  safety: (<svg viewBox="0 0 24 24"><path d="M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6z" /></svg>),
  log: (<svg viewBox="0 0 24 24"><path d="M6 4h12v16H6zM9 9h6M9 13h6" /></svg>),
  alerts: (<svg viewBox="0 0 24 24"><path d="M6 16v-5a6 6 0 0112 0v5l1.5 3h-15zM10 21a2 2 0 004 0" /></svg>),
};
const VIEW_LABELS: Record<View, [string, string]> = {
  dashboard: ['Positions', '仓位看板'],
  rules: ['Rules', '规则引擎'],
  backtest: ['Backtest', '回测器'],
  safety: ['Safety', '安全检查'],
  log: ['Log', '决策日志'],
  alerts: ['Alerts', '警报推送'],
};

export default function App() {
  const [view, setView] = useState<View>('dashboard');
  const [mode, setMode] = useState<DataMode>('sample');
  const [positions, setPositions] = useState<Position[]>(() => load('positions', seedPositions));
  const [rules, setRules] = useState<RulesConfig>(() => load('rules', () => DEFAULT_RULES));
  const [log, setLog] = useState<LogEntry[]>(() => load('log', () => []));
  const [alerts, setAlerts] = useState<AlertItem[]>(() => load('alerts', () => []));
  const [wallet, setWallet] = useState<WalletState | null>(null);
  const [lastPatrol, setLastPatrol] = useState<number | null>(null);
  const [patrolBusy, setPatrolBusy] = useState(false);
  const cooldownRef = useRef<Map<string, number>>(new Map());
  const stateRef = useRef({ positions, rules, mode });
  stateRef.current = { positions, rules, mode };

  useEffect(() => save('positions', positions), [positions]);
  useEffect(() => save('rules', rules), [rules]);
  useEffect(() => save('log', log.slice(0, 500)), [log]);
  useEffect(() => save('alerts', alerts.slice(0, 200)), [alerts]);

  const pushLog = useCallback((entries: Omit<LogEntry, 'id' | 'ts'>[]) => {
    const now = Date.now();
    setLog((prev) => [...entries.map((e) => ({ ...e, id: uid(), ts: now })), ...prev].slice(0, 500));
  }, []);

  const pushAlert = useCallback((symbol: string, title: string, body: string, level: AlertItem['level']) => {
    const key = `${symbol}:${title}`;
    const last = cooldownRef.current.get(key) ?? 0;
    if (Date.now() - last < ALERT_COOLDOWN_MS) return;
    cooldownRef.current.set(key, Date.now());
    setAlerts((prev) => [{ id: uid(), ts: Date.now(), symbol, title, body, level, read: false }, ...prev].slice(0, 200));
    if ('Notification' in window && Notification.permission === 'granted') {
      try { new Notification(`ProfitGuard · ${title}`, { body }); } catch { /* unsupported */ }
    }
  }, []);

  /** One patrol round: refresh prices, evaluate rules, execute simulated exits. */
  const patrol = useCallback(async (opts: { stressDropPct?: number; reason: string }) => {
    const { positions: current, rules: cfg, mode: m } = stateRef.current;
    setPatrolBusy(true);
    const entries: Omit<LogEntry, 'id' | 'ts'>[] = [];
    const next: Position[] = [];
    try {
      for (const pos of current) {
        if (pos.closed) { next.push(pos); continue; }
        let price = pos.currentPrice;
        let source: DataMode = pos.source;
        if (m !== 'sample' && pos.address) {
          try {
            const snap = await getToken(pos.address, m);
            if (snap.priceUsd) { price = snap.priceUsd; source = m; }
          } catch { /* keep last price; logged below as stale */ }
        } else {
          // Sample mode: gentle random walk so patrols have something to judge.
          price = pos.currentPrice * (1 + (Math.random() - 0.52) * 0.03);
          source = 'sample';
        }
        if (opts.stressDropPct) price *= 1 - opts.stressDropPct / 100;

        let updated: Position = {
          ...pos,
          currentPrice: price,
          peakPrice: Math.max(pos.peakPrice, price),
          source,
        };
        const event = evaluateRules(updated, price, cfg);
        if (event) {
          const { position: after, realisedUsd } = applyExit(updated, price, event.sellFrac);
          updated = after;
          entries.push({
            kind: 'trigger', symbol: pos.symbol, price, source,
            decision: `${event.type.toUpperCase()} triggered — simulated exit of ${Math.round(event.sellFrac * 100)}%`,
            reason: event.reason,
          });
          entries.push({
            kind: 'exit', symbol: pos.symbol, price, source,
            decision: `Locked ${fmtSignedUsd(realisedUsd)} (paper)`,
            reason: after.closed ? 'Position closed by rule.' : 'Partial exit; remainder still guarded.',
          });
          pushAlert(pos.symbol, `${pos.symbol} exit rule fired`, `${event.reason} Locked ${fmtSignedUsd(realisedUsd)} on paper.`, 'action');
        } else {
          const trig = nextTrigger(updated, cfg);
          entries.push({
            kind: 'patrol', symbol: pos.symbol, price, source,
            decision: 'Hold — no rule triggered',
            reason: `${fmtPct(pnlPct(updated))} floating; nearest trigger: ${trig.label} (${trig.distance}).`,
          });
          if (trig.level === 'warn' && trig.progress >= 0.85) {
            pushAlert(pos.symbol, `${pos.symbol} near exit line`, `${trig.label} — only ${trig.distance}.`, 'warn');
          }
        }
        next.push(updated);
      }
      setPositions(next);
      setLastPatrol(Date.now());
      pushLog([
        {
          kind: 'info', source: m,
          decision: `Patrol complete (${opts.reason})`,
          reason: `${current.filter((p) => !p.closed).length} open positions evaluated against ${6} rules.`,
        },
        ...entries,
      ]);
    } finally {
      setPatrolBusy(false);
    }
  }, [pushAlert, pushLog]);

  // Boot: detect data mode, then patrol now and every 15 minutes.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const m = await detectMode();
      if (cancelled) return;
      setMode(m);
      stateRef.current.mode = m;
      pushLog([{
        kind: 'info', source: m,
        decision: `Data mode: ${m}`,
        reason:
          m === 'live'
            ? 'CoinGecko Analyst API via local key proxy.'
            : m === 'public'
              ? 'CoinGecko public onchain API (no key configured).'
              : 'No key and public API unreachable — sample data, clearly labelled.',
      }]);
      await patrol({ reason: 'on load' });
    })();
    const timer = setInterval(() => patrol({ reason: 'scheduled 15-min patrol' }), PATROL_MS);
    return () => { cancelled = true; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const open = positions.filter((p) => !p.closed);
  const lockedTotal = positions.reduce((s, p) => s + p.lockedUsd, 0);
  const floatingTotal = open.reduce((s, p) => s + floatingUsd(p), 0);
  const exposureUsd = open.reduce((s, p) => s + positionValueUsd(p), 0);
  const exposurePct = rules.portfolioUsd > 0 ? (exposureUsd / rules.portfolioUsd) * 100 : 0;
  // Worst case vs cost: every remaining position exits at its stop price,
  // plus profit already locked. Bounded by the stop, by design.
  const worstCase =
    lockedTotal +
    open.reduce((s, p) => {
      const stopPrice = p.entryPrice * (1 - rules.stopLossPct / 100);
      return s + (stopPrice - p.entryPrice) * p.remainingQty;
    }, 0);
  const unread = alerts.filter((a) => !a.read).length;
  const topAlert = alerts.find((a) => !a.read);

  const connectWallet = async () => {
    try {
      const w = await connectWalletReadOnly();
      setWallet(w);
      pushLog([{
        kind: 'info', source: mode,
        decision: `Wallet connected read-only: ${shortAddress(w.address)}`,
        reason: 'No signature or transaction was requested. Balances are display-only.',
      }]);
    } catch (e) {
      pushAlert('WALLET', 'Wallet connect failed', e instanceof Error ? e.message : String(e), 'warn');
    }
  };

  return (
    <div className="shell">
      <header className="glass head">
        <div className="logo">
          Profit<span className="grad">Guard</span> 守盈哨兵
          <small>Floating profit evaporates when nobody watches the exit. ProfitGuard watches it.</small>
        </div>
        <div className="head-actions">
          <span className="status">
            <b>● LIVE</b> {mode === 'live' ? 'CoinGecko Analyst' : mode === 'public' ? 'CoinGecko public onchain' : 'Sample data'}
            {lastPatrol ? ` · patrol ${fmtTime(lastPatrol)}` : ''}
          </span>
          <span className={`badge ${mode}`}>{mode.toUpperCase()}</span>
          <button className="pill" onClick={() => patrol({ reason: 'manual' })} disabled={patrolBusy}>
            {patrolBusy ? 'Patrolling…' : 'Run patrol 巡检'}
          </button>
          <button className="pill primary" onClick={connectWallet}>
            {wallet ? shortAddress(wallet.address) : 'Connect wallet 连接钱包'}
          </button>
        </div>
      </header>

      {mode === 'sample' && (
        <div className="sample-banner">
          <b>Sample data</b> — prices and history below are simulated so the demo never breaks.
          Add a CoinGecko API key (<span className="mono">.env</span> + <span className="mono">npm run proxy</span>) for live Solana data.
        </div>
      )}

      {topAlert && view !== 'alerts' && (
        <div className="glass alert-banner">
          <span><b>{topAlert.title}</b>　{topAlert.body}</span>
          <button className="btn" onClick={() => setView('alerts')}>View alerts</button>
        </div>
      )}

      {wallet && (
        <section className="glass panel">
          <h3>Wallet (read-only) <small>只读钱包 · never signs</small></h3>
          <p className="hint mono">{wallet.address}</p>
          <div className="metrics">
            <div className="metric"><span>SOL BALANCE</span><b>{wallet.solBalance == null ? '—' : wallet.solBalance.toFixed(4)}</b></div>
            <div className="metric"><span>TOKEN ACCOUNTS</span><b>{wallet.tokenAccounts.length}</b></div>
          </div>
          {wallet.tokenAccounts.length > 0 && (
            <table>
              <tbody>
                {wallet.tokenAccounts.map((t) => (
                  <tr key={t.mint}>
                    <td className="mono">{shortAddress(t.mint)}</td>
                    <td className="mono">{t.amount.toLocaleString()}</td>
                    <td className="sub">Add as paper position from the dashboard to guard it with rules.</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {view === 'dashboard' && (
        <Dashboard
          mode={mode}
          positions={positions}
          rules={rules}
          lockedTotal={lockedTotal}
          floatingTotal={floatingTotal}
          exposurePct={exposurePct}
          worstCase={worstCase}
          unreadAlerts={unread}
          log={log}
          onPatrol={() => patrol({ reason: 'manual' })}
          onStress={() => patrol({ reason: 'stress test -6%', stressDropPct: 6 })}
          patrolBusy={patrolBusy}
          onAdd={(pos, entries) => { setPositions((p) => [pos, ...p]); pushLog(entries); }}
          pushLog={pushLog}
          goSafety={() => setView('safety')}
        />
      )}
      {view === 'rules' && (
        <RulesView rules={rules} onSave={(r) => {
          setRules(r);
          pushLog([{ kind: 'info', source: mode, decision: 'Rules updated', reason: `TP1 ${r.tp1Multiple}x sell ${Math.round(r.tp1SellFrac * 100)}%, TP2 ${r.tp2Multiple}x, pullback ${r.pullbackPct}%, stop -${r.stopLossPct}%, single cap ${r.singleCapPct}%, exposure cap ${r.exposureCapPct}%.` }]);
        }} />
      )}
      {view === 'backtest' && <BacktestView mode={mode} rules={rules} pushLog={pushLog} />}
      {view === 'safety' && <SafetyView mode={mode} pushLog={pushLog} />}
      {view === 'log' && <LogView log={log} onClear={() => setLog([])} />}
      {view === 'alerts' && (
        <AlertsView
          alerts={alerts}
          lastPatrol={lastPatrol}
          onReadAll={() => setAlerts((a) => a.map((x) => ({ ...x, read: true })))}
          onPatrol={() => patrol({ reason: 'manual from alerts' })}
          patrolBusy={patrolBusy}
        />
      )}

      <nav className="glass dock" aria-label="Features">
        {(Object.keys(VIEW_LABELS) as View[]).map((v) => (
          <button key={v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>
            <span className="ic">{ICONS[v]}</span>
            {VIEW_LABELS[v][0]}
            {v === 'alerts' && unread > 0 && <span className="n">{unread}</span>}
          </button>
        ))}
      </nav>

      <footer>
        Paper trading by default — no real-money trading, no transaction signing, ever.
        <br />
        Data by <a href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">CoinGecko</a>
        {' '}· Built for the Superteam Earn × CoinGecko Long Tail hackathon
      </footer>
    </div>
  );
}

function Rings({ exposurePct, lockedTotal, alertCount }: { exposurePct: number; lockedTotal: number; alertCount: number }) {
  const r1 = 36, r2 = 24;
  const c1 = 2 * Math.PI * r1, c2 = 2 * Math.PI * r2;
  const frac1 = Math.min(1, exposurePct / 100);
  const frac2 = Math.min(1, Math.max(0, lockedTotal) / 500);
  return (
    <div className="ringrow">
      <div className="ring">
        <svg width="78" height="78" viewBox="0 0 86 86">
          <circle cx="43" cy="43" r={r1} fill="none" stroke="rgba(255,45,85,.18)" strokeWidth="9" />
          <circle cx="43" cy="43" r={r1} fill="none" stroke="#ff2d55" strokeWidth="9" strokeLinecap="round"
            strokeDasharray={c1} strokeDashoffset={c1 * (1 - frac1)} transform="rotate(-90 43 43)" />
          <circle cx="43" cy="43" r={r2} fill="none" stroke="rgba(52,199,89,.18)" strokeWidth="9" />
          <circle cx="43" cy="43" r={r2} fill="none" stroke="#34c759" strokeWidth="9" strokeLinecap="round"
            strokeDasharray={c2} strokeDashoffset={c2 * (1 - frac2)} transform="rotate(-90 43 43)" />
        </svg>
        <div className="c"><b>{exposurePct.toFixed(0)}%</b><span>EXPOSURE</span></div>
      </div>
      <div className="legend">
        <div><i className="dot" style={{ background: '#ff2d55' }} />Exposure {exposurePct.toFixed(0)}%</div>
        <div><i className="dot" style={{ background: '#34c759' }} />Locked {fmtSignedUsd(lockedTotal)}</div>
        <div><i className="dot" style={{ background: '#ff9500' }} />{alertCount} alert{alertCount === 1 ? '' : 's'} pending</div>
      </div>
    </div>
  );
}

interface DashboardProps {
  mode: DataMode;
  positions: Position[];
  rules: RulesConfig;
  lockedTotal: number;
  floatingTotal: number;
  exposurePct: number;
  worstCase: number;
  unreadAlerts: number;
  log: LogEntry[];
  patrolBusy: boolean;
  onPatrol: () => void;
  onStress: () => void;
  onAdd: (pos: Position, entries: Omit<LogEntry, 'id' | 'ts'>[]) => void;
  pushLog: (entries: Omit<LogEntry, 'id' | 'ts'>[]) => void;
  goSafety: () => void;
}

function Dashboard(p: DashboardProps) {
  const open = p.positions.filter((x) => !x.closed);
  const closed = p.positions.filter((x) => x.closed);
  const alertCount = p.unreadAlerts;

  return (
    <>
      <section className="tiles">
        <div className="glass tile">
          <h4>LOCKED PROFIT 已锁定利润</h4>
          <div className={`num ${p.lockedTotal >= 0 ? 'up' : 'dn'}`}>{fmtSignedUsd(p.lockedTotal)}</div>
          <div className="sub">Banked by exit rules — cannot evaporate</div>
        </div>
        <div className="glass tile">
          <h4>FLOATING PNL 浮盈</h4>
          <div className={`num ${p.floatingTotal >= 0 ? 'up' : 'dn'}`}>{fmtSignedUsd(p.floatingTotal)}</div>
          <div className="sub">Not banked yet — rules are guarding it</div>
        </div>
        <div className="glass tile">
          <h4>RISK RINGS 风险圆环</h4>
          <Rings exposurePct={p.exposurePct} lockedTotal={p.lockedTotal} alertCount={alertCount} />
        </div>
        <div className="glass tile wide">
          <h4>POSITIONS · RULE PROGRESS 仓位与规则进度</h4>
          {open.length === 0 ? (
            <p className="sub">No open paper positions. Add one below — safety check runs first.</p>
          ) : (
            <table>
              <thead>
                <tr><th>Token</th><th className="hide-m">Entry → Now</th><th>Floating</th><th>Next trigger</th></tr>
              </thead>
              <tbody>
                {open.map((pos) => {
                  const trig = nextTrigger(pos, p.rules);
                  const pnl = pnlPct(pos);
                  return (
                    <tr key={pos.id}>
                      <td>
                        <span className="tk">{pos.symbol}</span>{' '}
                        <span className={`badge ${pos.source}`}>{pos.source}</span>
                        <div className="sub">
                          {fmtUsd(positionValueUsd(pos))} · peak {fmtPrice(pos.peakPrice)}
                          {pullbackFromPeakPct(pos) > 1 ? ` · -${pullbackFromPeakPct(pos).toFixed(1)}% from peak` : ''}
                          {pos.lockedUsd !== 0 ? ` · locked ${fmtSignedUsd(pos.lockedUsd)}` : ''}
                        </div>
                      </td>
                      <td className="hide-m mono">{fmtPrice(pos.entryPrice)} → {fmtPrice(pos.currentPrice)}</td>
                      <td className={pnl >= 0 ? 'up' : 'dn'}>
                        <b>{fmtPct(pnl)}</b>
                        <div className="sub">{fmtSignedUsd(floatingUsd(pos))}</div>
                      </td>
                      <td>
                        <div style={{ fontSize: 12.5 }}>{trig.label}</div>
                        <div className="bar">
                          <i style={{
                            width: `${Math.round(trig.progress * 100)}%`,
                            background: trig.level === 'warn' ? 'var(--orange)' : 'var(--blue)',
                          }} />
                        </div>
                        <div className={`sub ${trig.level === 'warn' ? 'wn' : ''}`}>{trig.distance}</div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {closed.length > 0 && (
            <p className="sub" style={{ marginTop: 8 }}>
              Closed by rules: {closed.map((c) => `${c.symbol} (${fmtSignedUsd(c.lockedUsd)})`).join(' · ')}
            </p>
          )}
          <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
            <button className="pill" onClick={p.onPatrol} disabled={p.patrolBusy}>Run patrol now</button>
            {p.mode === 'sample' && (
              <button className="pill" onClick={p.onStress} disabled={p.patrolBusy}>
                Stress test: -6% drop (sample)
              </button>
            )}
          </div>
        </div>
        <div className="glass tile">
          <h4>WORST CASE 最坏情况</h4>
          <div className="num dn">{fmtSignedUsd(p.worstCase)}</div>
          <div className="sub">Net result if every stop-loss fires (incl. locked)</div>
          <h4 style={{ marginTop: 16 }}>EXPOSURE CAP</h4>
          <div className="num" style={{ fontSize: 21 }}>{p.exposurePct.toFixed(0)}% <span className="mut" style={{ fontSize: 13 }}>/ {p.rules.exposureCapPct}%</span></div>
          <div className="sub">of {fmtUsd(p.rules.portfolioUsd)} paper portfolio</div>
        </div>
        <div className="glass tile wide">
          <h4>DECISION LOG · LATEST 决策日志</h4>
          <div className="log-list">
            {p.log.slice(0, 5).map((l) => (
              <div key={l.id}>
                <span className="t">{fmtTime(l.ts)}</span>
                <b>{l.decision}</b> <span className="mut">— {l.reason}</span>
              </div>
            ))}
            {p.log.length === 0 && <div className="mut">Patrol results will appear here, including holds and blocks.</div>}
          </div>
        </div>
        <div className="glass tile">
          <h4>EXIT RULES 退出规则</h4>
          <div className="legend" style={{ lineHeight: 2 }}>
            <div>Sell {Math.round(p.rules.tp1SellFrac * 100)}% at <b>{p.rules.tp1Multiple}x</b></div>
            <div>Sell rest at <b>{p.rules.tp2Multiple}x</b></div>
            <div>Exit on <b>-{p.rules.pullbackPct}%</b> from peak</div>
            <div>Stop-loss <b>-{p.rules.stopLossPct}%</b></div>
          </div>
        </div>
      </section>

      <AddPosition {...p} />
    </>
  );
}

function AddPosition(p: DashboardProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PoolSearchResult[]>([]);
  const [selected, setSelected] = useState<PoolSearchResult | null>(null);
  const [safety, setSafety] = useState<SafetyReport | null>(null);
  const [entryPrice, setEntryPrice] = useState('');
  const [sizeUsd, setSizeUsd] = useState('250');
  const [override, setOverride] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const search = async () => {
    setBusy(true); setError('');
    try {
      const rows = await searchPools(query || 'SOL', p.mode);
      setResults(rows);
      if (rows.length === 0) setError('No Solana pools matched. Try a symbol or paste a mint address.');
    } catch (e) {
      setError(`Search failed (${e instanceof Error ? e.message : e}). Sample tokens are still available offline.`);
      setResults(await searchPools(query, 'sample'));
    } finally { setBusy(false); }
  };

  const pick = async (row: PoolSearchResult) => {
    setSelected(row);
    setOverride(false);
    if (row.priceUsd) setEntryPrice(String(row.priceUsd));
    setBusy(true);
    try {
      const report = await getSafety(row.symbol, row.address, p.mode);
      setSafety(report);
      if (report.verdict !== 'ok') {
        p.pushLog([{
          kind: report.verdict === 'block' ? 'safety-block' : 'safety-warn',
          symbol: row.symbol, source: report.source,
          decision: `Safety ${report.verdict.toUpperCase()} for ${row.symbol}`,
          reason: report.checks.filter((c) => c.status === 'fail' || c.status === 'warn')
            .map((c) => `${c.label}: ${c.detail}`).join(' ') || 'See safety panel.',
        }]);
      }
    } finally { setBusy(false); }
  };

  const size = Number(sizeUsd) || 0;
  const singlePct = p.rules.portfolioUsd > 0 ? (size / p.rules.portfolioUsd) * 100 : 0;
  const exposureAfter = p.exposurePct + singlePct;
  const capBreach =
    singlePct > p.rules.singleCapPct
      ? `Single-position cap: ${singlePct.toFixed(0)}% > ${p.rules.singleCapPct}% limit.`
      : exposureAfter > p.rules.exposureCapPct
        ? `Exposure cap: would reach ${exposureAfter.toFixed(0)}% > ${p.rules.exposureCapPct}% limit.`
        : '';
  const blocked = safety?.verdict === 'block' && !override;

  const add = () => {
    if (!selected) return;
    const entry = Number(entryPrice);
    if (!entry || entry <= 0 || size <= 0) { setError('Entry price and size must be positive.'); return; }
    if (capBreach) {
      p.pushLog([{
        kind: 'skip', symbol: selected.symbol, source: p.mode,
        decision: `Skipped adding ${selected.symbol}`,
        reason: capBreach,
      }]);
      setError(capBreach + ' Logged as skipped. Reduce size or raise caps in Rules.');
      return;
    }
    const qty = size / entry;
    const pos: Position = {
      id: uid(),
      symbol: selected.symbol,
      name: selected.name,
      address: selected.address,
      poolAddress: selected.poolAddress,
      entryPrice: entry,
      sizeUsd: size,
      initialQty: qty,
      remainingQty: qty,
      currentPrice: selected.priceUsd ?? entry,
      peakPrice: Math.max(entry, selected.priceUsd ?? entry),
      lockedUsd: 0,
      tp1Done: false,
      closed: false,
      openedAt: Date.now(),
      source: selected.source,
    };
    p.onAdd(pos, [{
      kind: 'add', symbol: pos.symbol, price: entry, source: selected.source,
      decision: `Added paper position ${pos.symbol} ${fmtUsd(size)} @ ${fmtPrice(entry)}`,
      reason: safety
        ? `Safety verdict: ${safety.verdict}${override && safety.verdict === 'block' ? ' (user override, paper only)' : ''}. Exit rules armed.`
        : 'Exit rules armed.',
    }]);
    setSelected(null); setSafety(null); setResults([]); setQuery(''); setError('');
  };

  return (
    <section className="glass panel">
      <h3>Add paper position <small>添加仓位 · safety check runs first</small></h3>
      <p className="hint">
        Search Solana pools via CoinGecko onchain data, or try a sample token
        ({SAMPLE_TOKENS.map((t) => t.symbol).join(', ')} — XYZ demonstrates a safety block).
      </p>
      <div className="form-grid">
        <div className="field">
          <label>Token / pool search</label>
          <input value={query} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && search()} placeholder="e.g. BONK or mint address" />
        </div>
        <div className="field">
          <label>&nbsp;</label>
          <button className="btn blue" onClick={search} disabled={busy} style={{ width: '100%', padding: 11 }}>
            {busy ? 'Searching…' : 'Search pools'}
          </button>
        </div>
      </div>
      {error && <p className="wn" style={{ fontSize: 13, marginTop: 10 }}>{error}</p>}
      {results.length > 0 && (
        <div className="search-results">
          {results.map((r, i) => (
            <button key={`${r.poolAddress ?? r.symbol}-${i}`} className={selected === r ? 'sel' : ''} onClick={() => pick(r)}>
              <b>{r.poolName}</b>{' '}
              <span className={`badge ${r.source}`}>{r.source}</span>
              <span className="mut">
                {' '}· {r.priceUsd ? fmtPrice(r.priceUsd) : 'no price'}
                {r.liquidityUsd ? ` · liquidity ${fmtUsd(r.liquidityUsd)}` : ''}
              </span>
            </button>
          ))}
        </div>
      )}
      {selected && (
        <div style={{ marginTop: 14 }}>
          {safety && <SafetyCard report={safety} />}
          {safety?.verdict === 'block' && (
            <label style={{ display: 'flex', gap: 8, fontSize: 13, margin: '10px 0', alignItems: 'center' }}>
              <input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} />
              I understand the risk — add anyway (paper only, override is logged)
            </label>
          )}
          <div className="form-grid" style={{ marginTop: 10 }}>
            <div className="field">
              <label>Entry price (USD)</label>
              <input value={entryPrice} onChange={(e) => setEntryPrice(e.target.value)} inputMode="decimal" />
            </div>
            <div className="field">
              <label>Size (USD, paper)</label>
              <input value={sizeUsd} onChange={(e) => setSizeUsd(e.target.value)} inputMode="decimal" />
            </div>
            <div className="field">
              <label>&nbsp;</label>
              <button className="btn blue" onClick={add} disabled={blocked || busy} style={{ width: '100%', padding: 11 }}>
                {blocked ? 'Blocked by safety check' : `Add ${selected.symbol} with exit rules`}
              </button>
            </div>
          </div>
          {capBreach && <p className="wn" style={{ fontSize: 13, marginTop: 8 }}>{capBreach}</p>}
        </div>
      )}
    </section>
  );
}

function SafetyCard({ report }: { report: SafetyReport }) {
  const color = report.verdict === 'block' ? 'var(--red)' : report.verdict === 'warn' ? 'var(--orange)' : 'var(--green)';
  return (
    <div style={{ border: `1px solid ${color}`, borderRadius: 16, padding: '12px 16px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <b>Safety check · {report.symbol} <span className={`badge ${report.source}`}>{report.source}</span></b>
        <span style={{ color, fontWeight: 800, letterSpacing: 0.5 }}>
          {report.verdict === 'block' ? 'BLOCKED 拦截' : report.verdict === 'warn' ? 'CAUTION 谨慎' : 'OK 通过'}
          {report.score != null ? ` · GT ${report.score}/100` : ''}
        </span>
      </div>
      {report.checks.map((c) => (
        <div className="check-row" key={c.label}>
          <span><b>{c.label}</b><br /><span className="mut">{c.detail}</span></span>
          <span className={`tag ${c.status}`}>{c.status.toUpperCase()}</span>
        </div>
      ))}
    </div>
  );
}

function RulesView({ rules, onSave }: { rules: RulesConfig; onSave: (r: RulesConfig) => void }) {
  const [draft, setDraft] = useState(rules);
  const num = (key: keyof RulesConfig) => ({
    value: draft[key],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
      setDraft({ ...draft, [key]: Number(e.target.value) }),
  });
  return (
    <section className="glass panel">
      <h3>Exit rules <small>规则引擎 · decided before entry, enforced by patrol</small></h3>
      <p className="hint">
        The whole product in one panel: the exit is decided while you are calm,
        then the sentinel enforces it every 15 minutes so floating profit cannot
        quietly evaporate. Changes apply to the next patrol and are logged.
      </p>
      <div className="form-grid">
        <div className="field"><label>Take-profit 1 (x entry)</label><input type="number" step="0.1" min="1.1" {...num('tp1Multiple')} /></div>
        <div className="field"><label>Sell fraction at TP1 (0–1)</label><input type="number" step="0.05" min="0.05" max="1" {...num('tp1SellFrac')} /></div>
        <div className="field"><label>Take-profit 2 (x entry, sell rest)</label><input type="number" step="0.1" min="1.2" {...num('tp2Multiple')} /></div>
        <div className="field"><label>Pullback exit (% from peak)</label><input type="number" step="1" min="3" max="80" {...num('pullbackPct')} /></div>
        <div className="field"><label>Stop-loss (% below entry)</label><input type="number" step="1" min="3" max="90" {...num('stopLossPct')} /></div>
        <div className="field"><label>Single-position cap (% of portfolio)</label><input type="number" step="1" min="1" max="100" {...num('singleCapPct')} /></div>
        <div className="field"><label>Total exposure cap (%)</label><input type="number" step="1" min="1" max="100" {...num('exposureCapPct')} /></div>
        <div className="field"><label>Paper portfolio (USD)</label><input type="number" step="100" min="100" {...num('portfolioUsd')} /></div>
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
        <button className="btn blue" onClick={() => onSave(draft)}>Save rules</button>
        <button className="pill" onClick={() => setDraft(DEFAULT_RULES)}>Reset to defaults (2x / 4x / -20% / -25%)</button>
      </div>
      <div className="assumptions">
        Evaluation order per patrol: stop-loss → take-profit 2 → pullback exit → take-profit 1.
        The pullback exit only arms after price has been at least +20% above entry, so fresh
        positions are not shaken out by noise. All exits are simulated (paper) and logged.
      </div>
    </section>
  );
}

function BacktestView({ mode, rules, pushLog }: {
  mode: DataMode;
  rules: RulesConfig;
  pushLog: (entries: Omit<LogEntry, 'id' | 'ts'>[]) => void;
}) {
  const [symbol, setSymbol] = useState('WIF');
  const [days, setDays] = useState(180);
  const [initialUsd, setInitialUsd] = useState(1000);
  const [feePct, setFeePct] = useState(0.25);
  const [slippagePct, setSlippagePct] = useState(0.5);
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [source, setSource] = useState<DataMode>('sample');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async () => {
    setBusy(true); setError('');
    try {
      const token = SAMPLE_TOKENS.find((t) => t.symbol === symbol) ?? { symbol, name: symbol };
      const { candles, source: src } = await getOhlcv(token, mode, days);
      const res = runBacktest(candles, rules, initialUsd, feePct, slippagePct);
      setResult(res);
      setSource(src);
      pushLog([{
        kind: 'info', symbol, source: src,
        decision: `Backtest ${symbol} (${candles.length} daily candles, ${src} data)`,
        reason: `Rules ${fmtPct(res.returnRulesPct)} vs hold ${fmtPct(res.returnHoldPct)}; fee ${feePct}% + slippage ${slippagePct}% per sell.`,
      }]);
    } catch (e) {
      setError(`Backtest failed: ${e instanceof Error ? e.message : e}`);
    } finally { setBusy(false); }
  };

  const lines = useMemo(() => {
    if (!result) return [];
    return [
      { label: 'Exit rules', color: '#30d158', points: result.equityRules },
      { label: 'Buy & hold', color: '#ff453a', points: result.equityHold },
    ];
  }, [result]);

  return (
    <section className="glass panel">
      <h3>Backtester <small>回测器 · same rules vs buy-and-hold</small></h3>
      <p className="hint">
        Historical daily OHLCV from CoinGecko onchain pools (top pool for the token),
        including pools that later died where the data retains them. Decisions on candle
        closes; every simulated sell pays the fee and slippage below.
      </p>
      <div className="form-grid">
        <div className="field">
          <label>Token</label>
          <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>
            {SAMPLE_TOKENS.map((t) => <option key={t.symbol} value={t.symbol}>{t.symbol} — {t.name}</option>)}
          </select>
        </div>
        <div className="field"><label>History (days)</label>
          <input type="number" value={days} min={30} max={365} onChange={(e) => setDays(Number(e.target.value))} /></div>
        <div className="field"><label>Initial (USD)</label>
          <input type="number" value={initialUsd} min={10} onChange={(e) => setInitialUsd(Number(e.target.value))} /></div>
        <div className="field"><label>Fee per sell (%)</label>
          <input type="number" step="0.05" value={feePct} min={0} onChange={(e) => setFeePct(Number(e.target.value))} /></div>
        <div className="field"><label>Slippage per sell (%)</label>
          <input type="number" step="0.1" value={slippagePct} min={0} onChange={(e) => setSlippagePct(Number(e.target.value))} /></div>
        <div className="field"><label>&nbsp;</label>
          <button className="btn blue" onClick={run} disabled={busy} style={{ width: '100%', padding: 11 }}>
            {busy ? 'Running…' : 'Run backtest'}
          </button>
        </div>
      </div>
      {error && <p className="wn" style={{ fontSize: 13, marginTop: 10 }}>{error}</p>}
      {result && (
        <>
          <div style={{ marginTop: 16 }}>
            <span className={`badge ${source}`}>{source} data</span>{' '}
            <span className="sub">
              {source === 'sample'
                ? 'Simulated price path for demonstration — not real market history. Add an API key for live OHLCV.'
                : 'Real CoinGecko onchain OHLCV.'}
            </span>
          </div>
          <Chart lines={lines} />
          <div className="metrics">
            <div className="metric"><span>RULES FINAL</span><b className={result.returnRulesPct >= 0 ? 'up' : 'dn'}>{fmtUsd(result.finalRulesUsd)}</b><div className="sub">{fmtPct(result.returnRulesPct)}</div></div>
            <div className="metric"><span>HOLD FINAL</span><b className={result.returnHoldPct >= 0 ? 'up' : 'dn'}>{fmtUsd(result.finalHoldUsd)}</b><div className="sub">{fmtPct(result.returnHoldPct)}</div></div>
            <div className="metric"><span>LOCKED BY RULES</span><b>{fmtSignedUsd(result.lockedUsd)}</b><div className="sub">{result.trades.length} simulated exits</div></div>
            <div className="metric"><span>MAX DRAWDOWN</span><b>{result.maxDrawdownRulesPct.toFixed(0)}% <span className="mut" style={{ fontSize: 12 }}>vs {result.maxDrawdownHoldPct.toFixed(0)}% hold</span></b></div>
          </div>
          {result.trades.length > 0 && (
            <table>
              <thead><tr><th>Date</th><th>Action</th><th>Price</th><th>Proceeds</th><th>Realised</th></tr></thead>
              <tbody>
                {result.trades.map((t, i) => (
                  <tr key={i}>
                    <td>{new Date(t.time * 1000).toLocaleDateString()}</td>
                    <td>{t.action}</td>
                    <td className="mono">{fmtPrice(t.price)}</td>
                    <td className="mono">{fmtUsd(t.proceedsUsd)}</td>
                    <td className={t.realisedUsd >= 0 ? 'up' : 'dn'}>{fmtSignedUsd(t.realisedUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="assumptions">
            Assumptions shown with results: fee {feePct}% + slippage {slippagePct}% on every sell,
            including the final mark-to-market exit for both strategies. Rules: sell {Math.round(rules.tp1SellFrac * 100)}%
            at {rules.tp1Multiple}x, rest at {rules.tp2Multiple}x, exit on -{rules.pullbackPct}% from peak,
            stop-loss -{rules.stopLossPct}%. Past simulation is not a promise of future results.
          </div>
        </>
      )}
    </section>
  );
}

function SafetyView({ mode, pushLog }: {
  mode: DataMode;
  pushLog: (entries: Omit<LogEntry, 'id' | 'ts'>[]) => void;
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PoolSearchResult[]>([]);
  const [report, setReport] = useState<SafetyReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const search = async () => {
    setBusy(true); setError('');
    try {
      setResults(await searchPools(query || 'SOL', mode));
    } catch (e) {
      setError(`Search failed (${e instanceof Error ? e.message : e}).`);
      setResults(await searchPools(query, 'sample'));
    } finally { setBusy(false); }
  };

  const check = async (row: PoolSearchResult) => {
    setBusy(true);
    try {
      const r = await getSafety(row.symbol, row.address, mode);
      setReport(r);
      pushLog([{
        kind: r.verdict === 'block' ? 'safety-block' : r.verdict === 'warn' ? 'safety-warn' : 'info',
        symbol: row.symbol, source: r.source,
        decision: `Safety check ${row.symbol}: ${r.verdict.toUpperCase()}`,
        reason: r.checks.map((c) => `${c.label} ${c.status}`).join(' · '),
      }]);
    } finally { setBusy(false); }
  };

  return (
    <section className="glass panel">
      <h3>Token safety check <small>安全检查 · before any position is added</small></h3>
      <p className="hint">
        Liquidity depth, CoinGecko GT score and holder concentration from CoinGecko onchain
        token info. A BLOCK verdict stops the position being added (paper override is possible
        and logged). Try XYZ in sample mode to see a block.
      </p>
      <div className="form-grid">
        <div className="field">
          <label>Token / pool search</label>
          <input value={query} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && search()} placeholder="e.g. WIF or mint address" />
        </div>
        <div className="field"><label>&nbsp;</label>
          <button className="btn blue" onClick={search} disabled={busy} style={{ width: '100%', padding: 11 }}>
            {busy ? 'Working…' : 'Search'}
          </button>
        </div>
      </div>
      {error && <p className="wn" style={{ fontSize: 13, marginTop: 10 }}>{error}</p>}
      {results.length > 0 && (
        <div className="search-results">
          {results.map((r, i) => (
            <button key={`${r.poolAddress ?? r.symbol}-${i}`} onClick={() => check(r)}>
              <b>{r.poolName}</b> <span className={`badge ${r.source}`}>{r.source}</span>
              <span className="mut"> · {r.liquidityUsd ? `liquidity ${fmtUsd(r.liquidityUsd)}` : 'liquidity unknown'}</span>
            </button>
          ))}
        </div>
      )}
      {report && <div style={{ marginTop: 14 }}><SafetyCard report={report} /></div>}
    </section>
  );
}

function LogView({ log, onClear }: { log: LogEntry[]; onClear: () => void }) {
  const exportJsonl = () => {
    const text = log.map((l) => JSON.stringify(l)).join('\n');
    const blob = new Blob([text], { type: 'application/x-ndjson' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `profitguard-decision-log-${new Date().toISOString().slice(0, 10)}.jsonl`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <section className="glass panel">
      <h3>Decision log <small>决策日志 · every evaluation, including holds and blocks</small></h3>
      <p className="hint">
        Auditable by design: each patrol records what was seen, what was decided and why —
        including skipped and blocked actions, not just wins. Export as JSONL for review.
      </p>
      <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
        <button className="btn blue" onClick={exportJsonl} disabled={log.length === 0}>Export JSONL</button>
        <button className="pill" onClick={onClear} disabled={log.length === 0}>Clear log</button>
        <span className="sub" style={{ alignSelf: 'center' }}>{log.length} entries (kept locally in your browser)</span>
      </div>
      <div className="log-list">
        {log.map((l) => (
          <div key={l.id}>
            <span className="t">{fmtTime(l.ts)}</span>
            <span className="badge">{l.kind}</span>{' '}
            <b>{l.decision}</b>{' '}
            <span className="mut">— {l.reason}</span>{' '}
            <span className={`badge ${l.source}`}>{l.source}</span>
          </div>
        ))}
        {log.length === 0 && <div className="mut">No entries yet. Run a patrol from the dashboard.</div>}
      </div>
    </section>
  );
}

function AlertsView({ alerts, lastPatrol, onReadAll, onPatrol, patrolBusy }: {
  alerts: AlertItem[];
  lastPatrol: number | null;
  onReadAll: () => void;
  onPatrol: () => void;
  patrolBusy: boolean;
}) {
  const [perm, setPerm] = useState<string>(
    'Notification' in window ? Notification.permission : 'unsupported',
  );
  const enable = async () => {
    if (!('Notification' in window)) return;
    setPerm(await Notification.requestPermission());
  };
  return (
    <section className="glass panel">
      <h3>Patrol & alerts <small>定时巡检与警报推送</small></h3>
      <p className="hint">
        While the app is open, ProfitGuard re-checks every position every 15 minutes
        (and once on load). Rule triggers and near-trigger warnings land here and,
        with permission, as browser notifications. Repeat alerts for the same token
        and rule are cooled down for 30 minutes so nothing spams you.
        {lastPatrol ? ` Last patrol: ${fmtTime(lastPatrol)}.` : ''}
      </p>
      <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
        <button className="btn blue" onClick={onPatrol} disabled={patrolBusy}>
          {patrolBusy ? 'Patrolling…' : 'Run patrol now'}
        </button>
        {perm !== 'granted' && perm !== 'unsupported' && (
          <button className="pill" onClick={enable}>Enable browser notifications</button>
        )}
        {perm === 'granted' && <span className="badge live">NOTIFICATIONS ON</span>}
        <button className="pill" onClick={onReadAll} disabled={alerts.length === 0}>Mark all read</button>
      </div>
      <div className="log-list">
        {alerts.map((a) => (
          <div key={a.id} style={{ opacity: a.read ? 0.55 : 1 }}>
            <span className="t">{fmtTime(a.ts)}</span>
            <b className={a.level === 'action' ? 'wn' : ''}>{a.title}</b>{' '}
            <span className="mut">— {a.body}</span>
          </div>
        ))}
        {alerts.length === 0 && <div className="mut">No alerts yet. The sentinel is watching.</div>}
      </div>
    </section>
  );
}
