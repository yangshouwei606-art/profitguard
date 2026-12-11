import { useEffect, useRef } from 'react';
import { createChart, LineSeries, type UTCTimestamp } from 'lightweight-charts';

export interface ChartLine {
  label: string;
  color: string;
  points: { time: number; value: number }[];
}

/** Equity comparison chart (lightweight-charts by TradingView, Apache-2.0). */
export default function Chart({ lines }: { lines: ChartLine[] }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current) return;
    const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const chart = createChart(ref.current, {
      autoSize: true,
      layout: {
        background: { color: 'transparent' },
        textColor: dark ? '#a1a1a6' : '#6e6e73',
        fontFamily: '-apple-system, "SF Pro Text", sans-serif',
      },
      grid: {
        vertLines: { color: dark ? 'rgba(255,255,255,0.06)' : 'rgba(60,60,67,0.08)' },
        horzLines: { color: dark ? 'rgba(255,255,255,0.06)' : 'rgba(60,60,67,0.08)' },
      },
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false },
    });
    for (const line of lines) {
      const series = chart.addSeries(LineSeries, {
        color: line.color,
        lineWidth: 2,
        title: line.label,
        priceLineVisible: false,
      });
      const seen = new Set<number>();
      const data = line.points
        .filter((p) => {
          if (seen.has(p.time)) return false;
          seen.add(p.time);
          return Number.isFinite(p.value);
        })
        .sort((a, b) => a.time - b.time)
        .map((p) => ({ time: p.time as UTCTimestamp, value: p.value }));
      series.setData(data);
    }
    chart.timeScale().fitContent();
    return () => chart.remove();
  }, [lines]);

  return <div ref={ref} className="chart-box" />;
}
