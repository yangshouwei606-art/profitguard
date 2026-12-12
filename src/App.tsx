import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Chart from './components/Chart';
import LayoutPanel, { LayoutProvider, type CollapsedState } from './components/LayoutPanel';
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
import { getLang, pick, setLang, type Lang } from './lib/i18n';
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
  new Date(ts).toLocaleString(getLang() === 'zh' ? 'zh-CN' : 'en-US', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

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
  dashboard: ['仓位看板', 'Positions'],
  rules: ['规则引擎', 'Rules'],
  backtest: ['回测器', 'Backtest'],
  safety: ['安全检查', 'Safety'],
  log: ['决策日志', 'Log'],
  alerts: ['警报推送', 'Alerts'],
};

const DEFAULT_DASHBOARD_ORDER = [
  'summary',
  'risk',
  'positions',
  'worst',
  'log-latest',
  'exit-rules',
  'add-position',
];

const DEFAULT_COLLAPSED: CollapsedState = {
  'log-latest': true,
  'exit-rules': true,
};

function normalizeDashboardOrder(saved: string[]): string[] {
  // Migrate pre-summary layouts: the old locked/floating tiles merged into
  // one principal & gain/loss summary tile.
  const migrated = saved.map((id) => (id === 'locked' || id === 'floating' ? 'summary' : id));
  const known = [...new Set(migrated.filter((id) => DEFAULT_DASHBOARD_ORDER.includes(id)))];
  return [...known, ...DEFAULT_DASHBOARD_ORDER.filter((id) => !known.includes(id))];
}

function modeLabel(mode: DataMode): string {
  if (mode === 'live') return pick('Live data', '实时数据');
  if (mode === 'public') return pick('Public data', '公开数据');
  return pick('Sample data', '样例数据');
}

export default function App() {
  const [lang, setLangState] = useState<Lang>(getLang());
  const toggleLang = () => {
    const next: Lang = lang === 'en' ? 'zh' : 'en';
    setLang(next);
    setLangState(next);
  };
  const [view, setView] = useState<View>('dashboard');
  const [mode, setMode] = useState<DataMode>('sample');
  const [positions, setPositions] = useState<Position[]>(() => load('positions', seedPositions));
  const [rules, setRules] = useState<RulesConfig>(() => load('rules', () => DEFAULT_RULES));
  const [log, setLog] = useState<LogEntry[]>(() => load('log', () => []));
  const [alerts, setAlerts] = useState<AlertItem[]>(() => load('alerts', () => []));
  const [dashboardOrder, setDashboardOrder] = useState<string[]>(() =>
    normalizeDashboardOrder(load('dashboard-order', () => DEFAULT_DASHBOARD_ORDER)),
  );
  const [collapsedPanels, setCollapsedPanels] = useState<CollapsedState>(() =>
    load('collapsed-panels', () => DEFAULT_COLLAPSED),
  );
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
  useEffect(() => save('dashboard-order', dashboardOrder), [dashboardOrder]);
  useEffect(() => save('collapsed-panels', collapsedPanels), [collapsedPanels]);

  const resetLayout = useCallback(() => {
    setDashboardOrder(DEFAULT_DASHBOARD_ORDER);
    setCollapsedPanels(DEFAULT_COLLAPSED);
  }, []);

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
            const snap = await getToken(pos.address, m, pos.symbol, pos.coinId);
            if (snap.priceUsd) { price = snap.priceUsd; source = m; }
          } catch { /* keep last price; logged below as stale */ }
        } else {
          // Sample mode: gentle random walk so patrols have something to judge.
          price = pos.currentPrice * (1 + (Math.random() - 0.52) * 0.03);
          source = 'sample';
        }
        if (opts.stressDropPct) price *= 1 - opts.stressDropPct / 100;

        // First live price for a sample-seeded paper position: rebase the
        // entry/peak proportionally so the paper story starts from today's
        // real price instead of instantly stopping out on stale sample
        // prices. Logged openly; sizes and locked USD are unchanged.
        let base = pos;
        if (m !== 'sample' && pos.source === 'sample' && source === m && pos.currentPrice > 0) {
          const ratio = price / pos.currentPrice;
          if (ratio > 0 && Math.abs(ratio - 1) > 0.01) {
            const entryPrice = pos.entryPrice * ratio;
            base = {
              ...pos,
              entryPrice,
              peakPrice: Math.max(pos.peakPrice * ratio, price),
              initialQty: pos.sizeUsd / entryPrice,
              remainingQty: pos.remainingQty / ratio,
            };
            entries.push({
              kind: 'info', symbol: pos.symbol, price, source,
              decision: pick(`${pos.symbol} rebased to live price (paper)`, `${pos.symbol} 已按实时价重新定价（模拟盘）`),
              reason: pick(`Sample entry scaled to the live price ${fmtPrice(price)}; position size and locked profit unchanged.`, `样例入场价等比缩放至实时价 ${fmtPrice(price)}，仓位金额与已锁定利润不变。`),
            });
          }
        }

        let updated: Position = {
          ...base,
          currentPrice: price,
          peakPrice: Math.max(base.peakPrice, price),
          source,
        };
        const event = evaluateRules(updated, price, cfg);
        if (event) {
          const { position: after, realisedUsd } = applyExit(updated, price, event.sellFrac);
          updated = after;
          entries.push({
            kind: 'trigger', symbol: pos.symbol, price, source,
            decision: pick(`Exit rule triggered — paper-sold ${Math.round(event.sellFrac * 100)}%`, `退出规则已触发，模拟卖出 ${Math.round(event.sellFrac * 100)}%`),
            reason: event.reason,
          });
          entries.push({
            kind: 'exit', symbol: pos.symbol, price, source,
            decision: pick(`Locked ${fmtSignedUsd(realisedUsd)} (paper)`, `已锁定 ${fmtSignedUsd(realisedUsd)}（模拟盘）`),
            reason: after.closed ? pick('Position fully exited by the rules.', '仓位已按规则全部退出。') : pick('Partial exit done; the rest stays under rule guard.', '已部分退出，剩余仓位继续由规则守护。'),
          });
          pushAlert(pos.symbol, pick(`${pos.symbol} exit rule triggered`, `${pos.symbol} 退出规则已触发`), pick(`${event.reason} Paper-locked ${fmtSignedUsd(realisedUsd)}.`, `${event.reason} 模拟盘已锁定 ${fmtSignedUsd(realisedUsd)}。`), 'action');
        } else {
          const trig = nextTrigger(updated, cfg);
          entries.push({
            kind: 'patrol', symbol: pos.symbol, price, source,
            decision: pick('Hold — no rule triggered', '继续持有，未触发规则'),
            reason: pick(`Floating ${fmtPct(pnlPct(updated))}; nearest trigger: ${trig.label} (${trig.distance}).`, `浮盈 ${fmtPct(pnlPct(updated))}；最近触发点：${trig.label}（${trig.distance}）。`),
          });
          if (trig.level === 'warn' && trig.progress >= 0.85) {
            pushAlert(pos.symbol, pick(`${pos.symbol} nearing exit line`, `${pos.symbol} 接近退出线`), `${trig.label} — ${trig.distance}.`, 'warn');
          }
        }
        next.push(updated);
      }
      setPositions(next);
      setLastPatrol(Date.now());
      pushLog([
        {
          kind: 'info', source: m,
          decision: pick(`Patrol complete (${opts.reason})`, `巡检完成（${opts.reason}）`),
          reason: pick(`Checked ${current.filter((p) => !p.closed).length} open positions against the exit rules.`, `已按 6 条规则检查 ${current.filter((p) => !p.closed).length} 个未平仓位。`),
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
        decision: pick(`Data mode: ${modeLabel(m)}`, `数据模式：${modeLabel(m)}`),
        reason:
          m === 'live'
            ? pick('CoinGecko Analyst API via the local key proxy.', '通过本地密钥代理使用 CoinGecko Analyst API。')
            : m === 'public'
              ? pick('CoinGecko public onchain API (no key configured).', '使用 CoinGecko 公开链上 API（尚未配置密钥）。')
              : pick('No key and public API unreachable — clearly-labelled sample data in use.', '没有密钥且公开 API 不可达，当前使用已明确标注的样例数据。'),
      }]);
      await patrol({ reason: pick('on page open', '打开页面时') });
    })();
    const timer = setInterval(() => patrol({ reason: pick('15-minute schedule', '每 15 分钟定时巡检') }), PATROL_MS);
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
        decision: pick(`Wallet connected read-only: ${shortAddress(w.address)}`, `钱包已只读连接：${shortAddress(w.address)}`),
        reason: pick('No signature or transaction requested; balances are display-only.', '未请求签名或交易，余额仅供展示。'),
      }]);
    } catch (e) {
      pushAlert('WALLET', pick('Wallet connect failed', '钱包连接失败'), e instanceof Error ? e.message : String(e), 'warn');
    }
  };

  return (
    <LayoutProvider
      lang={lang}
      order={dashboardOrder}
      collapsed={collapsedPanels}
      onOrderChange={setDashboardOrder}
      onCollapsedChange={setCollapsedPanels}
    >
    <div className="shell">
      <header className="glass head">
        <div className="logo">
          {lang === 'zh' ? <>守盈<span className="grad">哨兵</span></> : <>Profit<span className="grad">Guard</span></>}
          <small>{pick('守盈哨兵 · Floating profit evaporates when nobody watches the exit. The sentinel watches it for you.', 'ProfitGuard · 没人盯着退出，浮盈就会蒸发。哨兵替你盯。')}</small>
        </div>
        <div className="head-actions">
          <span className="status">
            <b>● {pick('Running', '运行中')}</b> {mode === 'live' ? pick('CoinGecko Analyst live data', 'CoinGecko Analyst 实时数据') : mode === 'public' ? pick('CoinGecko public onchain data', 'CoinGecko 公开链上数据') : pick('Sample data', '样例数据')}
            {lastPatrol ? pick(` · last patrol ${fmtTime(lastPatrol)}`, ` · 上次巡检 ${fmtTime(lastPatrol)}`) : ''}
          </span>
          <span className={`badge ${mode}`}>{modeLabel(mode)}</span>
          <button className="pill" onClick={toggleLang} aria-label={pick('Switch to Chinese', '切换到英文')}>
            {lang === 'en' ? '中文' : 'EN'}
          </button>
          <button className="pill" onClick={() => patrol({ reason: pick('manual', '手动巡检') })} disabled={patrolBusy}>
            {patrolBusy ? pick('Patrolling…', '巡检中…') : pick('Patrol now', '立即巡检')}
          </button>
          <button className="pill primary" onClick={connectWallet}>
            {wallet ? shortAddress(wallet.address) : pick('Connect wallet', '连接钱包')}
          </button>
        </div>
      </header>

      {mode === 'sample' && (
        <div className="sample-banner">
          <b>{pick('Sample data', '样例数据')}</b>{pick(': prices below are simulated. With CoinGecko connected, live Solana data shows here.', '：下方价格是模拟的。接入 CoinGecko 后，这里会显示 Solana 实时数据。')}
        </div>
      )}

      <PatrolTimeline lastPatrol={lastPatrol} patrolBusy={patrolBusy} log={log} alerts={alerts} />

      {topAlert && view !== 'alerts' && (
        <div className="glass alert-banner">
          <span><b>{topAlert.title}</b>　{topAlert.body}</span>
          <button className="btn" onClick={() => setView('alerts')}>{pick('View alerts', '查看警报')}</button>
        </div>
      )}

      {wallet && (
        <LayoutPanel id="wallet" title={pick('Read-only wallet', '只读钱包')} subtitle={pick('Never signs', 'Wallet · 永不签名')} className="glass panel">
          <p className="hint mono wrap-anywhere">{wallet.address}</p>
          <div className="metrics">
            <div className="metric"><span>{pick('SOL balance', 'SOL 余额')}</span><b>{wallet.solBalance == null ? '—' : wallet.solBalance.toFixed(4)}</b></div>
            <div className="metric"><span>{pick('Token accounts', '代币账户')}</span><b>{wallet.tokenAccounts.length}</b></div>
          </div>
          {wallet.tokenAccounts.length > 0 && (
            <div className="table-scroll">
              <table>
                <tbody>
                  {wallet.tokenAccounts.map((t) => (
                    <tr key={t.mint}>
                      <td className="mono">{shortAddress(t.mint)}</td>
                      <td className="mono">{t.amount.toLocaleString()}</td>
                      <td className="sub">{pick('Add it as a paper position on the dashboard and guard it with exit rules.', '可在仓位看板添加为模拟仓位，并用退出规则守护。')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </LayoutPanel>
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
          order={dashboardOrder}
          onResetLayout={resetLayout}
          onPatrol={() => patrol({ reason: pick('manual', '手动巡检') })}
          onStress={() => patrol({ reason: pick('stress test -6%', '压力测试下跌 6%'), stressDropPct: 6 })}
          patrolBusy={patrolBusy}
          onAdd={(pos, entries) => { setPositions((p) => [pos, ...p]); pushLog(entries); }}
          pushLog={pushLog}
          goSafety={() => setView('safety')}
        />
      )}
      {view === 'rules' && (
        <RulesView rules={rules} onSave={(r) => {
          setRules(r);
          pushLog([{ kind: 'info', source: mode, decision: pick('Exit rules updated', '退出规则已更新'), reason: pick(`TP1 sell ${Math.round(r.tp1SellFrac * 100)}% at ${r.tp1Multiple}x, TP2 at ${r.tp2Multiple}x, ${r.pullbackPct}% pullback from peak exit (protects profit), ${r.stopLossPct}% below entry stop-loss (protects principal), single cap ${r.singleCapPct}%, exposure cap ${r.exposureCapPct}%.`, `第一止盈 ${r.tp1Multiple} 倍卖出 ${Math.round(r.tp1SellFrac * 100)}%，第二止盈 ${r.tp2Multiple} 倍，距最高价回撤 ${r.pullbackPct}% 全部退出（保利润），跌破入场价 ${r.stopLossPct}% 止损（保本金），单仓上限 ${r.singleCapPct}%，总敞口上限 ${r.exposureCapPct}%。`) }]);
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
          onPatrol={() => patrol({ reason: pick('manual from alerts', '从警报页手动巡检') })}
          patrolBusy={patrolBusy}
        />
      )}

      <nav className="glass dock" aria-label={pick('Features', '功能导航')}>
        {(Object.keys(VIEW_LABELS) as View[]).map((v) => (
          <button key={v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>
            <span className="ic">{ICONS[v]}</span>
            <span className="dock-label">{lang === 'zh' ? VIEW_LABELS[v][0] : VIEW_LABELS[v][1]}<small>{lang === 'zh' ? VIEW_LABELS[v][1] : VIEW_LABELS[v][0]}</small></span>
            {v === 'alerts' && unread > 0 && <span className="n">{unread}</span>}
          </button>
        ))}
      </nav>

      <footer>
        {pick('Paper trading by default — no real-money trades, and never a signature request.', '默认使用模拟盘——不进行真实资金交易，也永不请求交易签名。')}
        <br />
        Data by <a href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">CoinGecko</a>
        {' '}· {pick('Built for the Superteam Earn × CoinGecko Long Tail hackathon', '为 Superteam Earn × CoinGecko Long Tail 黑客松而建')}
      </footer>
    </div>
    </LayoutProvider>
  );
}


const fmtClock = (ts: number) =>
  new Date(ts).toLocaleTimeString(getLang() === 'zh' ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * 哨兵值班表 (direction C memory point): 24 ticks, one per 15-minute patrol
 * slot, ending at the next scheduled patrol. Lit ticks come from real
 * patrol-completion log entries; orange ticks from real alerts in that
 * slot; the glowing tick is the next patrol, with a live countdown.
 */
function PatrolTimeline({ lastPatrol, patrolBusy, log, alerts }: {
  lastPatrol: number | null;
  patrolBusy: boolean;
  log: LogEntry[];
  alerts: AlertItem[];
}) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const nextPatrol = lastPatrol ? lastPatrol + PATROL_MS : null;
  const anchor = nextPatrol ?? now;
  const start = anchor - 23 * PATROL_MS;
  const patrolTimes = log
    .filter((l) => l.kind === 'info' && (l.decision.startsWith('巡检完成') || l.decision.startsWith('Patrol complete')))
    .map((l) => l.ts);
  const alertTimes = alerts.map((a) => a.ts);

  const ticks = Array.from({ length: 24 }, (_, i) => {
    const slotStart = start + i * PATROL_MS;
    const slotEnd = slotStart + PATROL_MS;
    if (i === 23) return { slotStart, state: 'now' as const };
    if (alertTimes.some((t) => t >= slotStart && t < slotEnd)) return { slotStart, state: 'warn' as const };
    if (patrolTimes.some((t) => t >= slotStart && t < slotEnd)) return { slotStart, state: 'done' as const };
    return { slotStart, state: 'empty' as const };
  });
  const lastWarn = [...ticks].reverse().find((t) => t.state === 'warn');
  const remainMs = nextPatrol ? nextPatrol - now : null;
  const countdown =
    remainMs == null
      ? pick('first patrol running', '首次巡检中')
      : remainMs <= 0
        ? pick('due now', '即将巡检')
        : `${String(Math.floor(remainMs / 60000)).padStart(2, '0')}:${String(Math.floor((remainMs % 60000) / 1000)).padStart(2, '0')}`;

  return (
    <section className="patrol" aria-label={pick('Sentinel patrol roster', '哨兵值班表')}>
      <div className="patrol-head">
        <h2>{pick('Sentinel patrol roster', '哨兵值班表')}<small>{pick('哨兵值班表', 'Patrol')}</small></h2>
        <div className="patrol-next">
          {lastPatrol ? pick(`Last patrol ${fmtClock(lastPatrol)} · `, `上次巡检 ${fmtClock(lastPatrol)} · `) : ''}
          {patrolBusy ? pick('Patrolling now…', '正在巡检…') : <>{pick('Next', '下一次')} <b>{nextPatrol ? fmtClock(nextPatrol) : '—'}</b>{pick(` (${countdown} left)`, `（还剩 ${countdown}）`)}</>}
          {' '}· {pick('every 15 minutes', '每 15 分钟一轮')}
        </div>
      </div>
      <div className="patrol-ticks" aria-hidden="true">
        {ticks.map((t) => (
          <i
            key={t.slotStart}
            className={`${t.state === 'empty' ? '' : t.state}${t.state === 'now' && patrolBusy ? ' busy' : ''}`}
            title={`${fmtClock(t.slotStart)} ${t.state === 'warn' ? pick('alert sent', '发出警报') : t.state === 'done' ? pick('patrolled', '已巡检') : t.state === 'now' ? pick('next patrol', '下一次巡检') : pick('no record', '无记录')}`}
          />
        ))}
      </div>
      <div className="patrol-labels">
        <span>{fmtClock(start)}</span>
        {lastWarn && <span className="warn-note">{pick(`Orange tick: alert sent in the ${fmtClock(lastWarn.slotStart)} round`, `橙色格：${fmtClock(lastWarn.slotStart)} 那轮发出警报`)}</span>}
        <span>{nextPatrol ? fmtClock(nextPatrol) : ''}</span>
      </div>
    </section>
  );
}

interface RiskNumbersProps {
  exposurePct: number;
  exposureCapPct: number;
  portfolioUsd: number;
  lockedTotal: number;
  floatingTotal: number;
  alertCount: number;
  nearest: { symbol: string; label: string; distance: string; progress: number; warn: boolean } | null;
}

/** Plain-number risk panel: exposure vs cap, locked profit, floating PnL. */
function RiskNumbers(p: RiskNumbersProps) {
  const deployedUsd = (p.exposurePct / 100) * p.portfolioUsd;
  const exposureFrac = p.exposureCapPct > 0 ? Math.min(1, p.exposurePct / p.exposureCapPct) : 0;
  const overCap = p.exposurePct > p.exposureCapPct;
  return (
    <div className="risknums">
      <div className="risknum">
        <div className="risknum-head">
          <span className="summary-label">{pick('Exposure', '风险敞口')}</span>
          <span className={`risknum-value ${overCap ? 'dn' : ''}`}>
            {p.exposurePct.toFixed(0)}%{' '}
            <span className="risknum-cap">{pick(`of ${p.exposureCapPct}% cap`, `上限 ${p.exposureCapPct}%`)}</span>
          </span>
        </div>
        <div className="bar">
          <i style={{ width: `${Math.round(exposureFrac * 100)}%`, background: overCap ? 'var(--orange)' : 'var(--blue)' }} />
        </div>
        <div className="sub">
          {pick(
            `${fmtUsd(deployedUsd)} deployed of ${fmtUsd(p.portfolioUsd)} paper capital`,
            `已投入 ${fmtUsd(deployedUsd)}，模拟资金共 ${fmtUsd(p.portfolioUsd)}`,
          )}
        </div>
      </div>
      <div className="risknum">
        <div className="risknum-head">
          <span className="summary-label">{pick('Locked profit', '已锁定利润')}</span>
          <span className={`risknum-value ${p.lockedTotal >= 0 ? 'up' : 'dn'}`}>{fmtSignedUsd(p.lockedTotal)}</span>
        </div>
        <div className="sub">{pick('Banked by exit rules — it can no longer evaporate', '已由退出规则落袋，不会再蒸发')}</div>
      </div>
      <div className="risknum">
        <div className="risknum-head">
          <span className="summary-label">{pick('Floating PnL', '浮盈')}</span>
          <span className={`risknum-value ${p.floatingTotal >= 0 ? 'up' : 'dn'}`}>{fmtSignedUsd(p.floatingTotal)}</span>
        </div>
        {p.nearest ? (
          <>
            <div className="bar">
              <i
                style={{
                  width: `${Math.round(p.nearest.progress * 100)}%`,
                  background: p.nearest.warn ? 'var(--orange)' : 'var(--blue)',
                }}
              />
            </div>
            <div className={`sub ${p.nearest.warn ? 'wn' : ''}`}>
              {pick('Nearest exit trigger: ', '最近的退出触发：')}
              {p.nearest.symbol} · {p.nearest.label} · {p.nearest.distance}
            </div>
          </>
        ) : (
          <div className="sub">{pick('No open positions under guard', '暂无持仓在守护中')}</div>
        )}
      </div>
      <div className="risknum-alerts">
        <i className="dot" style={{ background: '#ff9f0a' }} />
        {pick(`${p.alertCount} alerts to review`, `${p.alertCount} 条警报待处理`)}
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
  order: string[];
  onResetLayout: () => void;
  patrolBusy: boolean;
  onPatrol: () => void;
  onStress: () => void;
  onAdd: (pos: Position, entries: Omit<LogEntry, 'id' | 'ts'>[]) => void;
  pushLog: (entries: Omit<LogEntry, 'id' | 'ts'>[]) => void;
  goSafety: () => void;
}

function Dashboard(p: DashboardProps) {
  // Desktop masonry: give each tile a row span matching its real height so
  // short panels leave no empty block under them (grid rows otherwise size
  // to the tallest tile in the row).
  const tilesRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const grid = tilesRef.current;
    if (!grid) return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const ROW = 4;
    const GAP = 18;
    const layout = () => {
      const tiles = Array.from(grid.children) as HTMLElement[];
      if (!mq.matches) {
        grid.classList.remove('masonry');
        tiles.forEach((t) => t.style.removeProperty('grid-row-end'));
        return;
      }
      grid.classList.add('masonry');
      tiles.forEach((t) => {
        t.style.removeProperty('grid-row-end');
        const h = t.getBoundingClientRect().height;
        const span = Math.max(1, Math.ceil((h + GAP) / ROW));
        t.style.gridRowEnd = `span ${span}`;
      });
    };
    layout();
    const ro = new ResizeObserver(() => layout());
    Array.from(grid.children).forEach((t) => ro.observe(t));
    mq.addEventListener('change', layout);
    return () => {
      ro.disconnect();
      mq.removeEventListener('change', layout);
    };
  });
  const open = p.positions.filter((x) => !x.closed);
  const closed = p.positions.filter((x) => x.closed);
  const alertCount = p.unreadAlerts;
  // Principal = paper money put in across every position, open or already
  // exited (sizeUsd is the USD committed at open). Gain/loss = profit
  // already locked by exits + floating PnL still at risk.
  const principalTotal = p.positions.reduce((s, x) => s + x.sizeUsd, 0);
  const totalPnl = p.lockedTotal + p.floatingTotal;
  const totalPnlPct = principalTotal > 0 ? (totalPnl / principalTotal) * 100 : 0;
  // Exit trigger closest to firing across open positions, for the risk panel.
  const nearestTrig = open
    .map((pos) => ({ symbol: pos.symbol, trig: nextTrigger(pos, p.rules) }))
    .sort((a, b) => b.trig.progress - a.trig.progress)[0];
  const nearest = nearestTrig
    ? {
        symbol: nearestTrig.symbol,
        label: nearestTrig.trig.label,
        distance: nearestTrig.trig.distance,
        progress: nearestTrig.trig.progress,
        warn: nearestTrig.trig.level !== 'ok',
      }
    : null;

  const panels: { id: string; node: ReactNode }[] = [
    {
      id: 'summary',
      node: (
        <LayoutPanel id="summary" title={pick('Principal & gain/loss', '本金与涨跌')} subtitle={pick('本金与涨跌', 'Principal · Gain/loss')} className="glass tile wide" draggable>
          <div className="summary-grid">
            <div className="summary-stat">
              <div className="summary-label">{pick('Principal', '本金')}</div>
              <div className="num">{fmtUsd(principalTotal)}</div>
              <div className="sub">{pick('Paper money put in (open + exited)', '已投入的模拟本金（持仓 + 已退出）')}</div>
            </div>
            <div className="summary-stat">
              <div className="summary-label">{pick('Gain/loss', '涨跌金额')}</div>
              <div className={`num ${totalPnl >= 0 ? 'up' : 'dn'}`}>
                {fmtSignedUsd(totalPnl)}{' '}
                <span className="summary-pct">{fmtPct(totalPnlPct)}</span>
              </div>
              <div className="sub">{pick('Locked + floating, vs principal', '已锁定 + 浮盈，相对本金')}</div>
            </div>
            <div className="summary-stat">
              <div className="summary-label">{pick('Locked profit', '已锁定利润')}</div>
              <div className={`num ${p.lockedTotal >= 0 ? 'up' : 'dn'}`}>{fmtSignedUsd(p.lockedTotal)}</div>
              <div className="sub">{pick('Banked by exit rules — it can no longer evaporate', '已由退出规则落袋，不会再蒸发')}</div>
            </div>
            <div className="summary-stat">
              <div className="summary-label">{pick('Floating PnL', '浮盈')}</div>
              <div className={`num ${p.floatingTotal >= 0 ? 'up' : 'dn'}`}>{fmtSignedUsd(p.floatingTotal)}</div>
              <div className="sub">{pick('Not banked yet — under rule guard', '尚未落袋，正在由规则守护')}</div>
            </div>
          </div>
        </LayoutPanel>
      ),
    },
    {
      id: 'risk',
      node: (
        <LayoutPanel id="risk" title={pick('Risk numbers', '风险数字')} subtitle={pick('风险数字', 'Risk numbers')} className="glass tile" draggable>
          <RiskNumbers
            exposurePct={p.exposurePct}
            exposureCapPct={p.rules.exposureCapPct}
            portfolioUsd={p.rules.portfolioUsd}
            lockedTotal={p.lockedTotal}
            floatingTotal={p.floatingTotal}
            alertCount={alertCount}
            nearest={nearest}
          />
        </LayoutPanel>
      ),
    },
    {
      id: 'positions',
      node: (
        <LayoutPanel
          id="positions"
          title={pick('Positions & rule progress', '仓位与规则进度')}
          subtitle={pick('仓位与规则进度', 'Positions · Rule progress')}
          className="glass tile wide"
          draggable
        >
          {open.length === 0 ? (
            <p className="sub">{pick('No open paper positions. Add one below — safety check runs first.', '暂无未平模拟仓位。可在下方添加，添加前会先做安全检查。')}</p>
          ) : (
            <div className="position-list" role="table" aria-label={pick('Positions and rule progress', '仓位与规则进度')}>
              <div className="position-row position-head" role="row">
                <span>{pick('Token', '代币')}</span>
                <span>{pick('Entry → Now', '成本 → 现价')}</span>
                <span>{pick('Floating', '浮盈')}</span>
                <span>{pick('Next trigger', '下一触发')}</span>
              </div>
              {open.map((pos) => {
                const trig = nextTrigger(pos, p.rules);
                const pnl = pnlPct(pos);
                return (
                  <div className="position-row" role="row" key={pos.id}>
                    <div className="position-token">
                      <span className="tk">{pos.symbol}</span>{' '}
                      <span className={`badge ${pos.source}`}>{modeLabel(pos.source)}</span>
                      <div className="sub">
                        {pick('Principal', '本金')} {fmtUsd(pos.sizeUsd)} · {pick('Value', '市值')} {fmtUsd(positionValueUsd(pos))} · {pick('peak', '最高价')} {fmtPrice(pos.peakPrice)}
                        {pullbackFromPeakPct(pos) > 1 ? pick(` · -${pullbackFromPeakPct(pos).toFixed(1)}% from peak`, ` · 距最高价 -${pullbackFromPeakPct(pos).toFixed(1)}%`) : ''}
                        {pos.lockedUsd !== 0 ? pick(` · locked ${fmtSignedUsd(pos.lockedUsd)}`, ` · 已锁定 ${fmtSignedUsd(pos.lockedUsd)}`) : ''}
                      </div>
                    </div>
                    <div className="position-price mono">
                      <span className="mobile-label">{pick('Entry → Now', '成本 → 现价')}</span>
                      {fmtPrice(pos.entryPrice)} → {fmtPrice(pos.currentPrice)}
                    </div>
                    <div className={`position-pnl ${pnl >= 0 ? 'up' : 'dn'}`}>
                      <span className="mobile-label">{pick('Floating', '浮盈')}</span>
                      <b>{fmtPct(pnl)}</b>
                      <div className="sub">{fmtSignedUsd(floatingUsd(pos))}</div>
                    </div>
                    <div className="position-trigger">
                      <span className="mobile-label">{pick('Next trigger', '下一触发')}</span>
                      <div style={{ fontSize: 12.5 }}>{trig.label}</div>
                      <div className="bar">
                        <i
                          style={{
                            width: `${Math.round(trig.progress * 100)}%`,
                            background: trig.level === 'warn' ? 'var(--orange)' : 'var(--blue)',
                          }}
                        />
                      </div>
                      <div className={`sub ${trig.level === 'warn' ? 'wn' : ''}`}>{trig.distance}</div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {closed.length > 0 && (
            <p className="sub" style={{ marginTop: 8 }}>
              {pick('Exited by rules: ', '已按规则退出：')}{closed.map((c) => `${c.symbol} (${fmtSignedUsd(c.lockedUsd)})`).join(' · ')}
            </p>
          )}
          <div className="button-row">
            <button className="pill" onClick={p.onPatrol} disabled={p.patrolBusy}>
              {pick('Patrol now', '立即巡检')}
            </button>
            {p.mode === 'sample' && (
              <button className="pill" onClick={p.onStress} disabled={p.patrolBusy}>
                {pick('Stress test: -6% (sample)', '压力测试：下跌 6%（样例）')}
              </button>
            )}
          </div>
        </LayoutPanel>
      ),
    },
    {
      id: 'worst',
      node: (
        <LayoutPanel id="worst" title={pick('Worst case', '最坏情况')} subtitle={pick('最坏情况', 'Worst case')} className="glass tile" draggable>
          <div className={`num ${p.worstCase >= 0 ? 'up' : 'dn'}`}>{fmtSignedUsd(p.worstCase)}</div>
          <div className="sub">{pick('Net result if every stop-loss fires (incl. locked profit)', '全部止损触发时的净结果（包含已锁定利润）')}</div>
          <h4 className="tile-subhead">{pick('Exposure cap', '总敞口上限')}</h4>
          <div className="num" style={{ fontSize: 21 }}>
            {p.exposurePct.toFixed(0)}%{' '}
            <span className="mut" style={{ fontSize: 13 }}>/ {p.rules.exposureCapPct}%</span>
          </div>
          <div className="sub">{pick('Paper portfolio', '模拟组合规模')} {fmtUsd(p.rules.portfolioUsd)}</div>
        </LayoutPanel>
      ),
    },
    {
      id: 'log-latest',
      node: (
        <LayoutPanel
          id="log-latest"
          title={pick('Latest decisions', '最新决策日志')}
          subtitle={pick('最新决策日志', 'Decision log · Latest')}
          className="glass tile wide"
          draggable
        >
          <div className="log-list">
            {p.log.slice(0, 5).map((l) => (
              <div key={l.id}>
                <span className="t">{fmtTime(l.ts)}</span>
                <b>{l.decision}</b> <span className="mut">— {l.reason}</span>
              </div>
            ))}
            {p.log.length === 0 && <div className="mut">{pick('Patrol results show here, including holds and blocks.', '巡检结果会显示在这里，包括继续持有和拦截记录。')}</div>}
          </div>
        </LayoutPanel>
      ),
    },
    {
      id: 'exit-rules',
      node: (
        <LayoutPanel id="exit-rules" title={pick('Exit rules', '退出规则')} subtitle={pick('退出规则', 'Exit rules')} className="glass tile" draggable>
          <div className="legend" style={{ lineHeight: 2 }}>
            <div>{pick(<>At <b>{p.rules.tp1Multiple}x</b> sell {Math.round(p.rules.tp1SellFrac * 100)}%</>, <>涨到 <b>{p.rules.tp1Multiple} 倍</b>卖出 {Math.round(p.rules.tp1SellFrac * 100)}%</>)}</div>
            <div>{pick(<>At <b>{p.rules.tp2Multiple}x</b> sell the rest</>, <>涨到 <b>{p.rules.tp2Multiple} 倍</b>卖出剩余仓位</>)}</div>
            <div>{pick(<><b>{p.rules.pullbackPct}%</b> pullback from peak — exit all (protects profit)</>, <>距最高价回撤 <b>{p.rules.pullbackPct}%</b> 全部退出（保利润）</>)}</div>
            <div>{pick(<><b>{p.rules.stopLossPct}%</b> below entry — stop-loss (protects principal)</>, <>跌破入场价 <b>{p.rules.stopLossPct}%</b> 止损（保本金）</>)}</div>
          </div>
        </LayoutPanel>
      ),
    },
    { id: 'add-position', node: <AddPosition {...p} /> },
  ];

  const orderedPanels = [...panels].sort(
    (a, b) => p.order.indexOf(a.id) - p.order.indexOf(b.id),
  );

  return (
    <>
      <div className="layout-toolbar glass">
        <span>{pick('Drag handles to reorder, chevrons to collapse.', '拖动手柄可排序，点箭头可折叠。')}</span>
        <button className="pill" onClick={p.onResetLayout}>
          {pick('Reset layout', '重置布局')}
        </button>
      </div>
      <section ref={tilesRef} className="tiles" aria-label={pick('Draggable positions dashboard', '可拖动排序的仓位看板')}>
        {orderedPanels.map((panel) => (
          <Fragment key={panel.id}>{panel.node}</Fragment>
        ))}
      </section>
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
      if (rows.length === 0) setError(pick('No matching Solana pools — try another symbol or paste a contract address.', '没有匹配的 Solana 流动性池，请换代币符号或粘贴合约地址。'));
    } catch (e) {
      setError(pick(`Search failed (${e instanceof Error ? e.message : e}). Sample tokens still work offline.`, `搜索失败（${e instanceof Error ? e.message : e}）。仍可离线使用样例代币。`));
      setResults(await searchPools(query, 'sample'));
    } finally { setBusy(false); }
  };

  const pickPool = async (row: PoolSearchResult) => {
    setSelected(row);
    setOverride(false);
    if (row.priceUsd) setEntryPrice(String(Number(row.priceUsd.toPrecision(6))));
    setBusy(true);
    try {
      const report = await getSafety(row.symbol, row.address, p.mode, row.coinId);
      setSafety(report);
      if (report.verdict !== 'ok') {
        p.pushLog([{
          kind: report.verdict === 'block' ? 'safety-block' : 'safety-warn',
          symbol: row.symbol, source: report.source,
          decision: pick(`${row.symbol} safety check ${report.verdict === 'block' ? 'failed — blocked' : 'needs caution'}`, `${row.symbol} 安全检查${report.verdict === 'block' ? '未通过，已拦截' : '需要谨慎'}`),
          reason: report.checks.filter((c) => c.status === 'fail' || c.status === 'warn')
            .map((c) => `${c.label}: ${c.detail}`).join(' ') || pick('See the safety panel.', '请查看安全检查面板。'),
        }]);
      }
    } finally { setBusy(false); }
  };

  const size = Number(sizeUsd) || 0;
  const singlePct = p.rules.portfolioUsd > 0 ? (size / p.rules.portfolioUsd) * 100 : 0;
  const exposureAfter = p.exposurePct + singlePct;
  const capBreach =
    singlePct > p.rules.singleCapPct
      ? pick(`Over the single-position cap: ${singlePct.toFixed(0)}% > ${p.rules.singleCapPct}%.`, `超过单仓上限：${singlePct.toFixed(0)}% > ${p.rules.singleCapPct}%。`)
      : exposureAfter > p.rules.exposureCapPct
        ? pick(`Over the exposure cap: would reach ${exposureAfter.toFixed(0)}%, above ${p.rules.exposureCapPct}%.`, `超过总敞口上限：添加后将达到 ${exposureAfter.toFixed(0)}%，高于 ${p.rules.exposureCapPct}%。`)
        : '';
  const blocked = safety?.verdict === 'block' && !override;

  const add = () => {
    if (!selected) return;
    const entry = Number(entryPrice);
    if (!entry || entry <= 0 || size <= 0) { setError(pick('Entry price and size must be above 0.', '入场价格和仓位金额必须大于 0。')); return; }
    if (capBreach) {
      p.pushLog([{
        kind: 'skip', symbol: selected.symbol, source: p.mode,
        decision: pick(`Skipped adding ${selected.symbol}`, `已跳过添加 ${selected.symbol}`),
        reason: capBreach,
      }]);
      setError(capBreach + pick(' Logged as skipped. Reduce the size or adjust caps in Rules.', ' 已记录为跳过。请减小仓位，或在规则引擎中调整上限。'));
      return;
    }
    const qty = size / entry;
    const pos: Position = {
      id: uid(),
      symbol: selected.symbol,
      name: selected.name,
      address: selected.address,
      poolAddress: selected.poolAddress,
      coinId: selected.coinId,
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
      decision: pick(`Added paper position ${pos.symbol} ${fmtUsd(size)} at ${fmtPrice(entry)}`, `已添加模拟仓位 ${pos.symbol} ${fmtUsd(size)}，入场价 ${fmtPrice(entry)}`),
      reason: safety
        ? pick(`Safety verdict: ${safety.verdict === 'block' ? 'blocked' : safety.verdict === 'warn' ? 'caution' : 'passed'}${override && safety.verdict === 'block' ? ' (user accepted the risk, paper only)' : ''}. Exit rules armed.`, `安全检查结果：${safety.verdict === 'block' ? '未通过' : safety.verdict === 'warn' ? '谨慎' : '通过'}${override && safety.verdict === 'block' ? '（用户已确认风险，仅限模拟盘）' : ''}。退出规则已启用。`)
        : pick('Exit rules armed.', '退出规则已启用。'),
    }]);
    setSelected(null); setSafety(null); setResults([]); setQuery(''); setError('');
  };

  return (
    <LayoutPanel
      id="add-position"
      title={pick('Add paper position', '添加模拟仓位')}
      subtitle={pick('Safety check runs first', 'Add paper position · 先做安全检查')}
      className="glass tile full add-panel"
      draggable
    >
      <p className="hint">
        {pick('Search Solana tokens via CoinGecko (onchain pools first), or try the sample tokens', '通过 CoinGecko 搜索 Solana 代币（优先链上流动性池），也可以试用样例代币')}
        {' '}({SAMPLE_TOKENS.map((t) => t.symbol).join(', ')}{pick('; XYZ demonstrates a safety block).', '；其中 XYZ 用来演示安全拦截）。')}
      </p>
      <div className="form-grid">
        <div className="field">
          <label>{pick('Search token / pool', '搜索代币 / 流动性池')}</label>
          <input value={query} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && search()} placeholder={pick('e.g. BONK or a contract address', '例如 BONK 或合约地址')} />
        </div>
        <div className="field">
          <label>&nbsp;</label>
          <button className="btn blue" onClick={search} disabled={busy} style={{ width: '100%', padding: 11 }}>
            {busy ? pick('Searching…', '搜索中…') : pick('Search pools', '搜索流动性池')}
          </button>
        </div>
      </div>
      {error && <p className="wn" style={{ fontSize: 13, marginTop: 10 }}>{error}</p>}
      {results.length > 0 && (
        <div className="search-results">
          {results.map((r, i) => (
            <button key={`${r.poolAddress ?? r.symbol}-${i}`} className={selected === r ? 'sel' : ''} onClick={() => pickPool(r)}>
              <b>{r.poolName}</b>{' '}
              <span className={`badge ${r.source}`}>{modeLabel(r.source)}</span>
              <span className="mut">
                {' '}· {r.priceUsd ? fmtPrice(r.priceUsd) : pick('no price', '暂无价格')}
                {r.liquidityUsd ? pick(` · liquidity ${fmtUsd(r.liquidityUsd)}`, ` · 流动性 ${fmtUsd(r.liquidityUsd)}`) : r.volumeUsd ? pick(` · 24h volume ${fmtUsd(r.volumeUsd)}`, ` · 24小时成交 ${fmtUsd(r.volumeUsd)}`) : ''}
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
              {pick('I understand the risk — add anyway (paper only; this override is logged)', '我了解风险，仍要添加（仅限模拟盘，本次确认会被记录）')}
            </label>
          )}
          <div className="form-grid" style={{ marginTop: 10 }}>
            <div className="field">
              <label>{pick('Entry price (USD)', '入场价格（美元）')}</label>
              <input value={entryPrice} onChange={(e) => setEntryPrice(e.target.value)} inputMode="decimal" />
            </div>
            <div className="field">
              <label>{pick('Size (USD, paper)', '仓位金额（美元，模拟盘）')}</label>
              <input value={sizeUsd} onChange={(e) => setSizeUsd(e.target.value)} inputMode="decimal" />
            </div>
            <div className="field">
              <label>&nbsp;</label>
              <button className="btn blue" onClick={add} disabled={blocked || busy} style={{ width: '100%', padding: 11 }}>
                {blocked ? pick('Blocked by safety check', '已被安全检查拦截') : pick(`Add ${selected.symbol} and arm exit rules`, `添加 ${selected.symbol} 并启用退出规则`)}
              </button>
            </div>
          </div>
          {capBreach && <p className="wn" style={{ fontSize: 13, marginTop: 8 }}>{capBreach}</p>}
        </div>
      )}
    </LayoutPanel>
  );
}

function SafetyCard({ report }: { report: SafetyReport }) {
  const [collapsed, setCollapsed] = useState(false);
  const color = report.verdict === 'block' ? 'var(--red)' : report.verdict === 'warn' ? 'var(--orange)' : 'var(--green)';
  const statusLabel = { pass: pick('Pass', '通过'), warn: pick('Caution', '谨慎'), fail: pick('Fail', '未通过'), unknown: pick('Unknown', '未知') } as const;
  return (
    <div className="safety-card" style={{ border: `1px solid ${color}` }}>
      <div className="safety-card-head">
        <b>{pick('Safety check', '安全检查')} · {report.symbol}{' '}
          <span className={`badge ${report.source}`}>{modeLabel(report.source)}</span>
        </b>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <span style={{ color, fontWeight: 800, letterSpacing: 0.5 }}>
            {report.verdict === 'block' ? pick('BLOCKED', '已拦截') : report.verdict === 'warn' ? pick('CAUTION', '需要谨慎') : pick('PASSED', '已通过')}
            {report.score != null ? ` · GT ${report.score}/100` : ''}
          </span>
          <button
            type="button"
            className="collapse-button"
            aria-label={pick(`${collapsed ? 'Expand' : 'Collapse'} safety details`, `${collapsed ? '展开' : '折叠'}安全检查详情`)}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((value) => !value)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
          </button>
        </span>
      </div>
      {!collapsed && report.checks.map((c) => (
        <div className="check-row" key={c.label}>
          <span><b>{c.label}</b><br /><span className="mut">{c.detail}</span></span>
          <span className={`tag ${c.status}`}>{statusLabel[c.status]}</span>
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
    <LayoutPanel id="rules-view" title={pick('Rules engine', '规则引擎')} subtitle={pick('Decide the exit before entry; patrols execute it', 'Exit rules · 入场前定好，巡检时执行')} className="glass panel">
      <p className="hint">
        {pick('The core of the product: decide how to exit while calm, then the sentinel enforces it every 15 minutes so floating profit cannot quietly evaporate. Changes apply from the next patrol and are written to the decision log.', '整个产品的核心都在这里：趁冷静时先决定如何退出，再由哨兵每 15 分钟严格执行，避免浮盈悄悄蒸发。修改会在下一次巡检生效，并写入决策日志。')}
      </p>
      <div className="form-grid">
        <div className="field"><label>{pick('Take-profit 1 (multiple)', '第一止盈倍数')}</label><input type="number" step="0.1" min="1.1" {...num('tp1Multiple')} /></div>
        <div className="field"><label>{pick('TP1 sell fraction (0–1)', '第一止盈卖出比例（0–1）')}</label><input type="number" step="0.05" min="0.05" max="1" {...num('tp1SellFrac')} /></div>
        <div className="field"><label>{pick('Take-profit 2 (multiple, sells rest)', '第二止盈倍数（卖出剩余）')}</label><input type="number" step="0.1" min="1.2" {...num('tp2Multiple')} /></div>
        <div className="field"><label>{pick('Pullback exit (% from peak, protects profit)', '回撤退出（距最高价 %，保利润）')}</label><input type="number" step="1" min="3" max="80" {...num('pullbackPct')} /></div>
        <div className="field"><label>{pick('Stop-loss (% below entry, protects principal)', '止损（低于入场价 %，保本金）')}</label><input type="number" step="1" min="3" max="90" {...num('stopLossPct')} /></div>
        <div className="field"><label>{pick('Single-position cap (% of portfolio)', '单仓上限（占组合 %）')}</label><input type="number" step="1" min="1" max="100" {...num('singleCapPct')} /></div>
        <div className="field"><label>{pick('Total exposure cap (%)', '总敞口上限（%）')}</label><input type="number" step="1" min="1" max="100" {...num('exposureCapPct')} /></div>
        <div className="field"><label>{pick('Paper portfolio size (USD)', '模拟组合规模（美元）')}</label><input type="number" step="100" min="100" {...num('portfolioUsd')} /></div>
      </div>
      <div className="button-row" style={{ marginTop: 16 }}>
        <button className="btn blue" onClick={() => onSave(draft)}>{pick('Save rules', '保存规则')}</button>
        <button className="pill" onClick={() => setDraft(DEFAULT_RULES)}>{pick('Reset defaults (2x / 4x / 20% / 25%)', '恢复默认（2 倍 / 4 倍 / 20% / 25%）')}</button>
      </div>
      <div className="assumptions">
        {pick('Evaluation order each patrol: stop-loss → TP2 → pullback exit → TP1. The pullback exit only arms after price has been at least 20% above entry, so fresh positions are not shaken out by normal noise. All exits are paper trades and fully logged.', '每轮巡检的判断顺序：止损 → 第二止盈 → 回撤退出 → 第一止盈。回撤退出只会在价格曾高于入场价至少 20% 后启用，避免新仓位被正常波动震出。所有退出均为模拟操作，并会完整记录。')}
      </div>
    </LayoutPanel>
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
        decision: pick(`Backtest ${symbol} (${candles.length} daily candles, ${modeLabel(src)})`, `回测 ${symbol}（${candles.length} 根日线，${modeLabel(src)}）`),
        reason: pick(`Exit rules ${fmtPct(res.returnRulesPct)} vs buy-and-hold ${fmtPct(res.returnHoldPct)}; fee ${feePct}% + slippage ${slippagePct}% per sell.`, `退出规则 ${fmtPct(res.returnRulesPct)}，买入持有 ${fmtPct(res.returnHoldPct)}；每次卖出手续费 ${feePct}% + 滑点 ${slippagePct}%。`),
      }]);
    } catch (e) {
      setError(pick(`Backtest failed: ${e instanceof Error ? e.message : e}`, `回测失败：${e instanceof Error ? e.message : e}`));
    } finally { setBusy(false); }
  };

  const lines = useMemo(() => {
    if (!result) return [];
    return [
      { label: pick('Exit rules', '退出规则'), color: '#30d158', points: result.equityRules },
      { label: pick('Buy & hold', '买入持有'), color: '#ff453a', points: result.equityHold },
    ];
  }, [result]);

  return (
    <LayoutPanel id="backtest-view" title={pick('Backtester', '回测器')} subtitle={pick('Exit rules vs buy-and-hold', 'Backtester · 退出规则 vs 买入持有')} className="glass panel">
      <p className="hint">
        {pick('Real CoinGecko daily history in live mode. Decisions on daily closes; every paper sell pays the fee and slippage below.', '使用 CoinGecko 的真实历史日线（实时模式）。按日线收盘价判断，每次模拟卖出都会扣除下方手续费和滑点。')}
      </p>
      <div className="form-grid">
        <div className="field">
          <label>{pick('Token', '代币')}</label>
          <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>
            {SAMPLE_TOKENS.map((t) => <option key={t.symbol} value={t.symbol}>{t.symbol} — {t.name}</option>)}
          </select>
        </div>
        <div className="field"><label>{pick('History (days)', '历史天数')}</label>
          <input type="number" value={days} min={30} max={365} onChange={(e) => setDays(Number(e.target.value))} /></div>
        <div className="field"><label>{pick('Initial capital (USD)', '初始资金（美元）')}</label>
          <input type="number" value={initialUsd} min={10} onChange={(e) => setInitialUsd(Number(e.target.value))} /></div>
        <div className="field"><label>{pick('Fee per sell (%)', '每次卖出手续费（%）')}</label>
          <input type="number" step="0.05" value={feePct} min={0} onChange={(e) => setFeePct(Number(e.target.value))} /></div>
        <div className="field"><label>{pick('Slippage per sell (%)', '每次卖出滑点（%）')}</label>
          <input type="number" step="0.1" value={slippagePct} min={0} onChange={(e) => setSlippagePct(Number(e.target.value))} /></div>
        <div className="field"><label>&nbsp;</label>
          <button className="btn blue" onClick={run} disabled={busy} style={{ width: '100%', padding: 11 }}>
            {busy ? pick('Running…', '回测中…') : pick('Run backtest', '开始回测')}
          </button>
        </div>
      </div>
      {error && <p className="wn" style={{ fontSize: 13, marginTop: 10 }}>{error}</p>}
      {result && (
        <>
          <div style={{ marginTop: 16 }}>
            <span className={`badge ${source}`}>{modeLabel(source)}</span>{' '}
            <span className="sub">
              {source === 'sample'
                ? pick('Simulated price path for demo — not real market history. Configure an API key for live OHLCV.', '演示用模拟价格路径，不是真实市场历史。配置 API 密钥后可使用实时 OHLCV。')
                : pick('Real CoinGecko daily history.', 'CoinGecko 真实历史日线数据。')}
            </span>
          </div>
          <Chart lines={lines} />
          <div className="metrics">
            <div className="metric"><span>{pick('Rules final value', '规则策略最终值')}</span><b className={result.returnRulesPct >= 0 ? 'up' : 'dn'}>{fmtUsd(result.finalRulesUsd)}</b><div className="sub">{fmtPct(result.returnRulesPct)}</div></div>
            <div className="metric"><span>{pick('Buy & hold final value', '买入持有最终值')}</span><b className={result.returnHoldPct >= 0 ? 'up' : 'dn'}>{fmtUsd(result.finalHoldUsd)}</b><div className="sub">{fmtPct(result.returnHoldPct)}</div></div>
            <div className="metric"><span>{pick('Locked by rules', '规则已锁定')}</span><b>{fmtSignedUsd(result.lockedUsd)}</b><div className="sub">{pick(`${result.trades.length} paper exits`, `${result.trades.length} 次模拟退出`)}</div></div>
            <div className="metric"><span>{pick('Max drawdown', '最大回撤')}</span><b>{result.maxDrawdownRulesPct.toFixed(0)}% <span className="mut" style={{ fontSize: 12 }}>{pick('hold', '买入持有')} {result.maxDrawdownHoldPct.toFixed(0)}%</span></b></div>
          </div>
          {result.trades.length > 0 && (
            <div className="table-scroll">
              <table>
                <thead><tr><th>{pick('Date', '日期')}</th><th>{pick('Action', '动作')}</th><th>{pick('Price', '价格')}</th><th>{pick('Proceeds', '卖出所得')}</th><th>{pick('Realised PnL', '已实现盈亏')}</th></tr></thead>
                <tbody>
                  {result.trades.map((t, i) => (
                    <tr key={i}>
                      <td>{new Date(t.time * 1000).toLocaleDateString(getLang() === 'zh' ? 'zh-CN' : 'en-US')}</td>
                      <td>{t.action}</td>
                      <td className="mono">{fmtPrice(t.price)}</td>
                      <td className="mono">{fmtUsd(t.proceedsUsd)}</td>
                      <td className={t.realisedUsd >= 0 ? 'up' : 'dn'}>{fmtSignedUsd(t.realisedUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="assumptions">
            {pick(`Assumptions included: ${feePct}% fee + ${slippagePct}% slippage on every sell, and the same exit cost for both strategies at the end. Rules: sell ${Math.round(rules.tp1SellFrac * 100)}% at ${rules.tp1Multiple}x, sell the rest at ${rules.tp2Multiple}x, ${rules.pullbackPct}% pullback from peak — exit all (protects profit), ${rules.stopLossPct}% below entry — stop-loss (protects principal). Past simulation is not future performance.`, `结果已包含以下假设：每次卖出手续费 ${feePct}% + 滑点 ${slippagePct}%，两种策略最后按市值退出时也同样扣除。规则：涨到 ${rules.tp1Multiple} 倍卖出 ${Math.round(rules.tp1SellFrac * 100)}%，涨到 ${rules.tp2Multiple} 倍卖出剩余，距最高价回撤 ${rules.pullbackPct}% 全部退出（保利润），跌破入场价 ${rules.stopLossPct}% 止损（保本金）。历史模拟不代表未来收益。`)}
          </div>
        </>
      )}
    </LayoutPanel>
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
      setError(pick(`Search failed (${e instanceof Error ? e.message : e}).`, `搜索失败（${e instanceof Error ? e.message : e}）。`));
      setResults(await searchPools(query, 'sample'));
    } finally { setBusy(false); }
  };

  const check = async (row: PoolSearchResult) => {
    setBusy(true);
    try {
      const r = await getSafety(row.symbol, row.address, mode, row.coinId);
      setReport(r);
      pushLog([{
        kind: r.verdict === 'block' ? 'safety-block' : r.verdict === 'warn' ? 'safety-warn' : 'info',
        symbol: row.symbol, source: r.source,
        decision: pick(`Safety check ${row.symbol}: ${r.verdict === 'block' ? 'blocked' : r.verdict === 'warn' ? 'caution' : 'passed'}`, `安全检查 ${row.symbol}：${r.verdict === 'block' ? '未通过' : r.verdict === 'warn' ? '需要谨慎' : '已通过'}`),
        reason: r.checks.map((c) => `${c.label}: ${c.status}`).join(' · '),
      }]);
    } finally { setBusy(false); }
  };

  return (
    <LayoutPanel id="safety-view" title={pick('Token safety check', '代币安全检查')} subtitle={pick('Check before adding a position', 'Safety check · 添加仓位前先检查')} className="glass panel">
      <p className="hint">
        {pick('Checks liquidity, volume, market cap and holder concentration from CoinGecko live and onchain data. Failures block adding a position; a paper override is possible but fully logged. In sample mode, search XYZ to see a block.', '根据 CoinGecko 实时与链上数据检查流动性、成交量、市值和持仓集中度。未通过时会阻止添加仓位；模拟盘可确认风险后继续，但会被完整记录。样例模式下可搜索 XYZ 查看拦截效果。')}
      </p>
      <div className="form-grid">
        <div className="field">
          <label>{pick('Search token / pool', '搜索代币 / 流动性池')}</label>
          <input value={query} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && search()} placeholder={pick('e.g. WIF or a contract address', '例如 WIF 或合约地址')} />
        </div>
        <div className="field"><label>&nbsp;</label>
          <button className="btn blue" onClick={search} disabled={busy} style={{ width: '100%', padding: 11 }}>
            {busy ? pick('Checking…', '检查中…') : pick('Search', '搜索')}
          </button>
        </div>
      </div>
      {error && <p className="wn" style={{ fontSize: 13, marginTop: 10 }}>{error}</p>}
      {results.length > 0 && (
        <div className="search-results">
          {results.map((r, i) => (
            <button key={`${r.poolAddress ?? r.symbol}-${i}`} onClick={() => check(r)}>
              <b>{r.poolName}</b> <span className={`badge ${r.source}`}>{modeLabel(r.source)}</span>
              <span className="mut"> · {r.liquidityUsd ? pick(`liquidity ${fmtUsd(r.liquidityUsd)}`, `流动性 ${fmtUsd(r.liquidityUsd)}`) : r.volumeUsd ? pick(`24h volume ${fmtUsd(r.volumeUsd)}`, `24小时成交 ${fmtUsd(r.volumeUsd)}`) : pick('liquidity unknown', '流动性未知')}</span>
            </button>
          ))}
        </div>
      )}
      {report && <div style={{ marginTop: 14 }}><SafetyCard report={report} /></div>}
    </LayoutPanel>
  );
}

const LOG_KIND_LABELS: Record<LogEntry['kind'], [string, string]> = {
  info: ['Info', '信息'],
  patrol: ['Patrol', '巡检'],
  trigger: ['Rule trigger', '规则触发'],
  exit: ['Exit', '退出'],
  add: ['Add position', '添加仓位'],
  skip: ['Skipped', '已跳过'],
  'safety-block': ['Safety block', '安全拦截'],
  'safety-warn': ['Safety caution', '安全提醒'],
};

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
    <LayoutPanel id="log-view" title={pick('Decision log', '决策日志')} subtitle={pick('Holds, skips and blocks included', 'Decision log · 包含持有、跳过和拦截')} className="glass panel">
      <p className="hint">
        {pick('Built for audit: every patrol records what it saw, what it decided and why — not just wins, but skips and blocks too. Exportable as JSONL.', '为可审计而设计：每轮巡检都会记录当时看到什么、决定什么以及原因，不只记录盈利，也包括跳过和被拦截的操作。可导出 JSONL 复盘。')}
      </p>
      <div className="button-row" style={{ marginBottom: 12 }}>
        <button className="btn blue" onClick={exportJsonl} disabled={log.length === 0}>{pick('Export JSONL', '导出 JSONL')}</button>
        <button className="pill" onClick={onClear} disabled={log.length === 0}>{pick('Clear log', '清空日志')}</button>
        <span className="sub" style={{ alignSelf: 'center' }}>{pick(`${log.length} entries (stored in this browser)`, `共 ${log.length} 条（保存在本机浏览器）`)}</span>
      </div>
      <div className="log-list">
        {log.map((l) => (
          <div key={l.id}>
            <span className="t">{fmtTime(l.ts)}</span>
            <span className="badge">{pick(LOG_KIND_LABELS[l.kind][0], LOG_KIND_LABELS[l.kind][1])}</span>{' '}
            <b>{l.decision}</b>{' '}
            <span className="mut">— {l.reason}</span>{' '}
            <span className={`badge ${l.source}`}>{modeLabel(l.source)}</span>
          </div>
        ))}
        {log.length === 0 && <div className="mut">{pick('No log entries yet — run a patrol from the dashboard.', '暂无日志，请先在仓位看板运行一次巡检。')}</div>}
      </div>
    </LayoutPanel>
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
    <LayoutPanel id="alerts-view" title={pick('Scheduled patrol & alerts', '定时巡检与警报推送')} subtitle={pick('定时巡检与警报推送', 'Patrol & alerts')} className="glass panel">
      <p className="hint">
        {pick('While the app is open, ProfitGuard re-checks every position every 15 minutes, and once immediately on page open. Rule triggers and near-triggers appear here; with permission they also send browser notifications. Repeat alerts for the same token and rule cool down for 30 minutes.', '应用打开期间，守盈哨兵每 15 分钟重新检查全部仓位，打开页面时也会立即检查一次。规则触发和接近触发的提醒会显示在这里；授权后还会发送浏览器通知。同一代币、同一规则的重复警报会冷却 30 分钟，避免刷屏。')}
        {lastPatrol ? pick(` Last patrol: ${fmtTime(lastPatrol)}.`, ` 上次巡检：${fmtTime(lastPatrol)}。`) : ''}
      </p>
      <div className="button-row" style={{ marginBottom: 14 }}>
        <button className="btn blue" onClick={onPatrol} disabled={patrolBusy}>
          {patrolBusy ? pick('Patrolling…', '巡检中…') : pick('Patrol now', '立即巡检')}
        </button>
        {perm !== 'granted' && perm !== 'unsupported' && (
          <button className="pill" onClick={enable}>{pick('Enable browser notifications', '开启浏览器通知')}</button>
        )}
        {perm === 'granted' && <span className="badge live">{pick('Notifications on', '通知已开启')}</span>}
        <button className="pill" onClick={onReadAll} disabled={alerts.length === 0}>{pick('Mark all read', '全部标为已读')}</button>
      </div>
      <div className="log-list">
        {alerts.map((a) => (
          <div key={a.id} style={{ opacity: a.read ? 0.55 : 1 }}>
            <span className="t">{fmtTime(a.ts)}</span>
            <b className={a.level === 'action' ? 'wn' : ''}>{a.title}</b>{' '}
            <span className="mut">— {a.body}</span>
          </div>
        ))}
        {alerts.length === 0 && <div className="mut">{pick('No alerts — the sentinel is on watch.', '暂无警报，哨兵正在值守。')}</div>}
      </div>
    </LayoutPanel>
  );
}
