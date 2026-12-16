import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  BarChart2,
  Camera,
  Check,
  Columns2,
  Flame,
  Gauge,
  Layers,
  Loader2,
  Network,
  PlusCircle,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  TrendingUp,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { GlobalFilterBar } from './GlobalFilterBar';
import { EMPTY_MULTI_FILTER, MultiFilterState } from './MultiSelectFilter';
import { ThroughputDiagnosticTab } from './ThroughputDiagnosticTab';
import { RtOverTimeDiagnosticTab } from './RtOverTimeDiagnosticTab';
import { AdvancedDiagnosticTab } from './AdvancedDiagnosticTabs';
import { PerformanceTestRun } from '../types/performance';
import { copyChartContainerAsPng } from '../utils/chartExport';
import {
  AppHistogramData,
  BaselineAppHistogramData,
  DiagnosticHistogramPayload,
  HistogramBin,
  LegendByMode,
  LegendSeriesItem,
  SavedDiagnosticChart,
} from '../utils/offlineData';

interface DiagnosticChartsViewProps {
  run: PerformanceTestRun;
  baselineRuns: PerformanceTestRun[];
  theme: 'dark' | 'light';
  savedChartCount: number;
  onChartSaved: (chart: SavedDiagnosticChart, showInReport: boolean) => void;
  onOpenCustomCharts: () => void;
}

const BIN_PRESETS = [50, 100, 250, 500, 1000];
const BASELINE_COLORS = ['#A855F7', '#EC4899', '#14B8A6', '#94A3B8'];

function shortRunCode(r: PerformanceTestRun): string {
  const m = r.name.match(/#([^\s]+)$/);
  return m ? `#${m[1]}` : `#${r.id.replace(/^vault-[a-z0-9_]+-/i, '')}`;
}

function findBinLabelForMs(bins: HistogramBin[], ms: number): string | null {
  if (!Number.isFinite(ms) || ms < 0 || bins.length === 0) return null;
  for (const b of bins) {
    if (b.isOverflow && ms >= b.binStart) return b.label;
    if (!b.isOverflow && b.binEnd !== null && ms >= b.binStart && ms < b.binEnd) {
      return b.label;
    }
  }
  return bins[bins.length - 1]?.label ?? null;
}

function computeNiceYAxis(maxVal: number, yMode: 'count' | 'pct'): { max: number; ticks: number[] } {
  if (yMode === 'pct') {
    const raw = Math.max(maxVal * 1.12, 4);
    const step = raw <= 20 ? 5 : raw <= 40 ? 10 : raw <= 80 ? 20 : 25;
    const top = Math.min(100, Math.ceil(raw / step) * step);
    const ticks: number[] = [];
    for (let v = 0; v <= top; v += step) ticks.push(v);
    if (ticks[ticks.length - 1] !== top) ticks.push(top);
    return { max: top, ticks };
  }
  const raw = Math.max(maxVal * 1.12, 4);
  const mag = Math.pow(10, Math.floor(Math.log10(raw / 4)));
  const norm = raw / 4 / mag;
  const niceStep = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const top = Math.ceil(raw / niceStep) * niceStep;
  const ticks: number[] = [];
  for (let v = 0; v <= top + niceStep * 0.001; v += niceStep) {
    ticks.push(Math.round(v));
  }
  return { max: Math.round(top), ticks };
}

function buildStackedRows(
  bins: HistogramBin[],
  legendSeries: LegendSeriesItem[],
  hiddenKeys: Set<string>,
  yMode: 'count' | 'pct'
): Record<string, unknown>[] {
  return bins.map((bin) => {
    const row: Record<string, unknown> = {
      ...bin,
      __bin: bin,
    };
    const src = yMode === 'pct' ? bin.breakdownPct : bin.breakdown;
    for (const s of legendSeries) {
      row[s.key] = hiddenKeys.has(s.key) ? 0 : src?.[s.key] ?? 0;
    }
    return row;
  });
}

const SingleHistogramPanel: React.FC<{
  testIdLabel: string;
  isCurrent: boolean;
  deltaP95Pct?: number | null;
  subtitle: string;
  color: string;
  bins: HistogramBin[];
  p95Ms: number;
  slaP95Ms: number;
  rtSlaEnabled: boolean;
  yMode: 'count' | 'pct';
  yMax: number;
  yTicks: number[];
  showYAxis: boolean;
  theme: 'dark' | 'light';
  useSlaBarColors?: boolean;
  legendSeries?: LegendSeriesItem[];
  hiddenKeys?: Set<string>;
}> = ({
  testIdLabel,
  isCurrent,
  deltaP95Pct,
  subtitle,
  color,
  bins,
  p95Ms,
  slaP95Ms,
  rtSlaEnabled,
  yMode,
  yMax,
  yTicks,
  showYAxis,
  theme,
  useSlaBarColors = false,
  legendSeries = [],
  hiddenKeys = new Set<string>(),
}) => {
  const isLight = theme === 'light';
  const gridStroke = isLight ? '#E2E8F0' : '#1F2937';
  const tickFill = isLight ? '#475569' : '#9CA3AF';
  const maxLabelLen = useMemo(
    () => bins.reduce((m, b) => Math.max(m, String(b.label || '').length), 4),
    [bins]
  );
  const xAxisHeight = Math.min(110, Math.max(58, Math.ceil(maxLabelLen * 5.6) + 24));
  const p95BinLabel = findBinLabelForMs(bins, p95Ms);
  const slaBinLabel = rtSlaEnabled && slaP95Ms > 0 ? findBinLabelForMs(bins, slaP95Ms) : null;
  const isStacked = legendSeries.length > 0;
  const visibleSeries = useMemo(
    () => legendSeries.filter((s) => !hiddenKeys.has(s.key)),
    [legendSeries, hiddenKeys]
  );
  const chartData = useMemo(
    () => (isStacked ? buildStackedRows(bins, legendSeries, hiddenKeys, yMode) : bins),
    [isStacked, bins, legendSeries, hiddenKeys, yMode]
  );

  const getBarColor = (bin: HistogramBin): string => {
    if (!useSlaBarColors) return color;
    if (rtSlaEnabled && slaP95Ms > 0) {
      if (bin.binStart >= slaP95Ms) return '#EF4444';
      if (bin.binEnd !== null && bin.binEnd > slaP95Ms) return '#F59E0B';
      return color;
    }
    return bin.isOverflow ? '#F59E0B' : color;
  };

  const improved = deltaP95Pct !== null && deltaP95Pct !== undefined && deltaP95Pct < -0.5;
  const regressed = deltaP95Pct !== null && deltaP95Pct !== undefined && deltaP95Pct > 0.5;

  return (
    <div
      data-panel-title={`${testIdLabel}${isCurrent ? ' (Current)' : ''} · P95 ${Math.round(p95Ms)}ms`}
      className={`flex flex-col py-2.5 ${
        showYAxis
          ? 'min-w-[300px] flex-[1.15] pl-2 pr-1.5'
          : 'min-w-[250px] flex-1 px-1.5'
      }`}
    >
      {/* Fixed 2-line compact panel header for pixel-perfect row alignment */}
      <div className={`mb-1.5 space-y-0.5 ${showYAxis ? 'pl-[52px]' : 'pl-4'}`}>
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ backgroundColor: color }} />
            <span className="metric-num truncate text-xs font-bold text-[#F9FAFB]">
              {testIdLabel}
            </span>
            {isCurrent && (
              <span className="rounded bg-[#06B6D4]/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-[#22D3EE]">
                Current
              </span>
            )}
          </div>
          {!isCurrent && deltaP95Pct !== null && deltaP95Pct !== undefined && (
            <span
              className={`metric-num rounded px-1.5 py-0.5 text-[9.5px] font-semibold ${
                improved
                  ? 'bg-[#10B981]/15 text-[#10B981]'
                  : regressed
                  ? 'bg-[#EF4444]/15 text-[#EF4444]'
                  : 'bg-[#1F2937] text-[#9CA3AF]'
              }`}
              title="Current P95 delta compared to this baseline"
            >
              Cur {deltaP95Pct > 0 ? '+' : ''}
              {deltaP95Pct.toFixed(1)}%
            </span>
          )}
        </div>
        <div className="metric-num truncate text-[10px] text-[#9CA3AF]">{subtitle}</div>
      </div>

      {/* Synchronized Recharts Histogram */}
      <div className="h-[290px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={chartData}
            margin={{
              top: 18,
              right: 8,
              left: showYAxis ? 4 : 16,
              bottom: 8,
            }}
            barCategoryGap="8%"
          >
            <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
            <XAxis
              dataKey="label"
              interval={bins.length > 20 ? Math.floor(bins.length / 10) : 0}
              height={xAxisHeight}
              axisLine={{ stroke: gridStroke }}
              tickLine={false}
              tick={(props: { x?: number; y?: number; payload?: { value?: string | number } }) => {
                const x = Number(props.x ?? 0);
                const y = Number(props.y ?? 0);
                const full = String(props.payload?.value ?? '');
                const display = full.length > 18 ? `${full.slice(0, 16)}…` : full;
                return (
                  <g transform={`translate(${x},${y})`}>
                    <title>{full}</title>
                    <text
                      x={0}
                      y={0}
                      dx={-6}
                      dy={3}
                      textAnchor="end"
                      fill={tickFill}
                      fontSize={9}
                      fontFamily="JetBrains Mono, monospace"
                      transform="rotate(-90)"
                    >
                      {display}
                    </text>
                  </g>
                );
              }}
              label={{
                value: 'Response Time (ms)',
                position: 'insideBottom',
                offset: -2,
                fill: tickFill,
                fontSize: 9.5,
                fontWeight: 600,
              }}
            />
            <YAxis
              domain={[0, yMax]}
              ticks={yTicks}
              hide={!showYAxis}
              tick={{ fill: tickFill, fontSize: 9.5, fontFamily: 'JetBrains Mono, monospace' }}
              axisLine={showYAxis ? { stroke: gridStroke } : false}
              tickLine={false}
              width={52}
              tickFormatter={(v) =>
                yMode === 'pct'
                  ? `${Number(v).toFixed(0)}%`
                  : v >= 1000
                  ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k`
                  : String(v)
              }
              label={
                showYAxis
                  ? {
                      value: yMode === 'pct' ? 'Share (%)' : 'Transactions',
                      angle: -90,
                      position: 'insideLeft',
                      offset: 8,
                      fill: tickFill,
                      fontSize: 10,
                      style: { textAnchor: 'middle' },
                    }
                  : undefined
              }
            />
            <Tooltip
              cursor={{ fill: isLight ? 'rgba(15,23,42,0.05)' : 'rgba(255,255,255,0.05)' }}
              content={({ active, payload }) => {
                if (!active || !payload || payload.length === 0) return null;
                const raw = payload[0].payload as Record<string, unknown>;
                const bin = (raw.__bin || raw) as HistogramBin;
                const breakdownItems = isStacked
                  ? visibleSeries
                      .map((s) => ({
                        ...s,
                        count: bin.breakdown?.[s.key] ?? 0,
                        pct: bin.breakdownPct?.[s.key] ?? 0,
                      }))
                      .filter((x) => x.count > 0)
                      .sort((a, b) => b.count - a.count)
                  : [];
                return (
                  <div
                    className="rounded-md border px-2.5 py-2 text-xs shadow-lg min-w-[200px]"
                    style={{
                      backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                      borderColor: isLight ? '#CBD5E1' : '#374151',
                      color: isLight ? '#0F172A' : '#F9FAFB',
                    }}
                  >
                    <div className="metric-num font-semibold" style={{ color }}>
                      {testIdLabel} ·{' '}
                      {bin.isOverflow
                        ? `≥ ${bin.binStart.toLocaleString()} ms`
                        : `${bin.binStart.toLocaleString()}–${bin.binEnd?.toLocaleString()} ms`}
                    </div>
                    <div className="mt-1 space-y-0.5 text-[11px]">
                      <div className="flex justify-between gap-4">
                        <span className="opacity-75">Total Transactions:</span>
                        <strong className="metric-num">
                          {bin.count.toLocaleString()} ({bin.pct.toFixed(1)}%)
                        </strong>
                      </div>
                      {!isStacked && (
                        <div className="flex justify-between gap-4">
                          <span className="opacity-75">Cumulative:</span>
                          <strong className="metric-num">{bin.cumulativePct.toFixed(2)}%</strong>
                        </div>
                      )}
                      {breakdownItems.length > 0 && (
                        <div className="mt-1 space-y-0.5 border-t border-[#1F2937]/40 pt-1">
                          {breakdownItems.map((it) => (
                            <div key={it.key} className="flex items-center justify-between gap-3">
                              <span className="inline-flex items-center gap-1.5 min-w-0">
                                <span
                                  className="h-2 w-2 shrink-0 rounded-sm"
                                  style={{ backgroundColor: it.color }}
                                />
                                <span className="max-w-[160px] truncate">{it.label}</span>
                              </span>
                              <strong className="metric-num shrink-0">
                                {yMode === 'pct'
                                  ? `${it.pct.toFixed(1)}%`
                                  : it.count.toLocaleString()}
                              </strong>
                            </div>
                          ))}
                        </div>
                      )}
                      {bin.errorCount > 0 && (
                        <div className="flex justify-between gap-4 text-[#EF4444]">
                          <span>Errors:</span>
                          <strong className="metric-num">{bin.errorCount.toLocaleString()}</strong>
                        </div>
                      )}
                    </div>
                  </div>
                );
              }}
            />
            {p95BinLabel && (
              <ReferenceLine
                x={p95BinLabel}
                stroke="#F59E0B"
                strokeDasharray="4 4"
                strokeWidth={1.3}
                label={{
                  value: `P95 ${Math.round(p95Ms)}ms`,
                  position: 'top',
                  fill: '#F59E0B',
                  fontSize: 9.5,
                }}
              />
            )}
            {slaBinLabel && slaBinLabel !== p95BinLabel && (
              <ReferenceLine
                x={slaBinLabel}
                stroke="#EF4444"
                strokeDasharray="5 3"
                strokeWidth={1.3}
              />
            )}
            {isStacked ? (
              visibleSeries.map((s) => (
                <Bar
                  key={s.key}
                  stackId="hist"
                  dataKey={s.key}
                  name={s.label}
                  fill={s.color}
                  isAnimationActive={false}
                />
              ))
            ) : (
              <Bar
                dataKey={yMode === 'pct' ? 'pct' : 'count'}
                name={yMode === 'pct' ? '% Share' : 'Transactions'}
                radius={[3, 3, 0, 0]}
                isAnimationActive={false}
              >
                {bins.map((bin, idx) => (
                  <Cell key={`cell-${idx}`} fill={getBarColor(bin)} />
                ))}
              </Bar>
            )}
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
};

export const AppHistogramCard: React.FC<{
  appData: AppHistogramData;
  currentLabel: string;
  binMs: number;
  slaP95Ms: number;
  rtSlaEnabled: boolean;
  layoutMode: 'side-by-side' | 'grouped';
  yMode: 'count' | 'pct';
  legendBy?: LegendByMode;
  theme: 'dark' | 'light';
  customTitle?: string;
  scopeBadge?: string;
  headerActions?: React.ReactNode;
  footerContent?: React.ReactNode;
}> = ({
  appData,
  currentLabel,
  binMs,
  slaP95Ms,
  rtSlaEnabled,
  layoutMode,
  yMode,
  legendBy = 'testId',
  theme,
  customTitle,
  scopeBadge,
  headerActions,
  footerContent,
}) => {
  const cardRef = useRef<HTMLDivElement>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'downloaded'>('idle');
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(new Set());

  const baselines: BaselineAppHistogramData[] = appData.baselines || [];
  const hasBaselines = baselines.length > 0;
  const legendSeries: LegendSeriesItem[] = useMemo(
    () => (legendBy !== 'testId' ? appData.legendSeries || [] : []),
    [legendBy, appData.legendSeries]
  );
  const isStackedLegend = legendSeries.length > 0;
  const visibleLegendSeries = useMemo(
    () => legendSeries.filter((s) => !hiddenKeys.has(s.key)),
    [legendSeries, hiddenKeys]
  );

  useEffect(() => {
    setHiddenKeys(new Set());
  }, [legendBy, appData.appName]);

  const toggleLegendKey = (key: string) => {
    setHiddenKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const isLight = theme === 'light';
  const gridStroke = isLight ? '#E2E8F0' : '#1F2937';
  const tickFill = isLight ? '#475569' : '#9CA3AF';

  const p95BinLabel = findBinLabelForMs(appData.bins, appData.p95Ms);
  const slaBinLabel =
    rtSlaEnabled && slaP95Ms > 0 ? findBinLabelForMs(appData.bins, slaP95Ms) : null;
  const maxLabelLen = useMemo(
    () => appData.bins.reduce((m, b) => Math.max(m, String(b.label || '').length), 4),
    [appData.bins]
  );
  const xAxisHeight = Math.min(115, Math.max(60, Math.ceil(maxLabelLen * 5.8) + 24));

  const mergedData = useMemo(() => {
    return appData.bins.map((curBin, idx) => {
      const row: Record<string, unknown> = {
        label: curBin.label,
        binStart: curBin.binStart,
        binEnd: curBin.binEnd,
        isOverflow: curBin.isOverflow,
        currentBin: curBin,
        current: yMode === 'pct' ? curBin.pct : curBin.count,
      };
      baselines.forEach((b, bIdx) => {
        const bBin = b.bins[idx];
        row[`base_${bIdx}`] = bBin ? (yMode === 'pct' ? bBin.pct : bBin.count) : 0;
        row[`baseBin_${bIdx}`] = bBin || null;
      });
      return row;
    });
  }, [appData.bins, baselines, yMode]);

  const sharedYAxis = useMemo(() => {
    const field = yMode === 'pct' ? 'pct' : 'count';
    const binVal = (b: HistogramBin) => {
      if (!isStackedLegend) return b[field];
      const src = yMode === 'pct' ? b.breakdownPct : b.breakdown;
      return visibleLegendSeries.reduce((acc, s) => acc + (src?.[s.key] ?? 0), 0);
    };
    let maxVal = 0;
    for (const b of appData.bins) {
      const v = binVal(b);
      if (v > maxVal) maxVal = v;
    }
    for (const base of baselines) {
      for (const b of base.bins) {
        const v = binVal(b);
        if (v > maxVal) maxVal = v;
      }
    }
    return computeNiceYAxis(maxVal, yMode);
  }, [appData.bins, baselines, yMode, isStackedLegend, visibleLegendSeries]);

  const singleRunStackedData = useMemo(
    () =>
      !hasBaselines && isStackedLegend
        ? buildStackedRows(appData.bins, legendSeries, hiddenKeys, yMode)
        : [],
    [hasBaselines, isStackedLegend, appData.bins, legendSeries, hiddenKeys, yMode]
  );

  const getSingleBarColor = (bin: HistogramBin): string => {
    if (rtSlaEnabled && slaP95Ms > 0) {
      if (bin.binStart >= slaP95Ms) return '#EF4444';
      if (bin.binEnd !== null && bin.binEnd > slaP95Ms) return '#F59E0B';
      return '#06B6D4';
    }
    return bin.isOverflow ? '#F59E0B' : '#06B6D4';
  };

  const handleCopyPng = async () => {
    const res = await copyChartContainerAsPng(
      cardRef.current,
      `${appData.appName} — Response Time Histogram (${binMs} ms bins)`,
      theme
    );
    if (res === 'copied' || res === 'downloaded') {
      setCopyState(res);
      window.setTimeout(() => setCopyState('idle'), 1800);
    }
  };

  return (
    <div
      ref={cardRef}
      className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden"
    >
      {/* Card Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <BarChart2 className="h-4 w-4 text-[#06B6D4]" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
            {customTitle || `${appData.appName} — Response Time Distribution`}
          </h3>
          {scopeBadge && (
            <span className="rounded border border-[#06B6D4]/30 bg-[#06B6D4]/10 px-2 py-0.5 text-[10px] font-medium text-[#22D3EE]">
              {scopeBadge}
            </span>
          )}
          <span className="metric-num rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10px] text-[#9CA3AF]">
            {appData.totalSamples.toLocaleString()} tx · {binMs} ms bins
          </span>
          {appData.hasOverflow && (
            <span className="metric-num rounded border border-[#F59E0B]/30 bg-[#F59E0B]/10 px-2 py-0.5 text-[10px] text-[#F59E0B]">
              Overflow ≥ {appData.effectiveMaxMs.toLocaleString()} ms
            </span>
          )}
          {/* Compact per-baseline P95 delta pills */}
          {baselines.map((b, bIdx) => {
            const pct = b.p95Ms > 0 ? ((appData.p95Ms - b.p95Ms) / b.p95Ms) * 100 : null;
            const improved = pct !== null && pct < -0.5;
            const regressed = pct !== null && pct > 0.5;
            return (
              <span
                key={b.runId}
                className="metric-num inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10px]"
                title={`${b.label} P95: ${Math.round(b.p95Ms).toLocaleString()} ms (${b.totalSamples.toLocaleString()} tx)`}
              >
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: BASELINE_COLORS[bIdx % BASELINE_COLORS.length] }}
                />
                <span className="text-[#9CA3AF]">vs {b.label} P95:</span>
                <strong
                  className={
                    improved
                      ? 'text-[#10B981]'
                      : regressed
                      ? 'text-[#EF4444]'
                      : 'text-[#D1D5DB]'
                  }
                >
                  {pct !== null ? `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%` : '—'}
                </strong>
              </span>
            );
          })}
        </div>
        <div className="no-print flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopyPng}
            className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE] transition-colors"
          >
            {copyState === 'idle' ? (
              <>
                <Camera className="h-3 w-3" />
                Copy PNG
              </>
            ) : (
              <>
                <Check className="h-3 w-3 text-[#10B981]" />
                {copyState === 'copied' ? 'Copied' : 'Saved'}
              </>
            )}
          </button>
          {headerActions}
        </div>
      </div>

      {/* Percentile & Spread Strip */}
      <div className="grid grid-cols-4 gap-2 border-b border-[#1F2937]/70 bg-[#0B0F19]/40 px-4 py-2 text-[11px] sm:grid-cols-7">
        {[
          { label: 'Min', value: `${Math.round(appData.minMs).toLocaleString()} ms`, tone: 'text-[#9CA3AF]' },
          { label: 'Avg', value: `${Math.round(appData.avgMs).toLocaleString()} ms`, tone: 'text-[#10B981]' },
          { label: 'P50', value: `${Math.round(appData.p50Ms).toLocaleString()} ms`, tone: 'text-[#22D3EE]' },
          { label: 'P90', value: `${Math.round(appData.p90Ms).toLocaleString()} ms`, tone: 'text-[#06B6D4]' },
          { label: 'P95', value: `${Math.round(appData.p95Ms).toLocaleString()} ms`, tone: 'text-[#F59E0B]' },
          { label: 'P99', value: `${Math.round(appData.p99Ms).toLocaleString()} ms`, tone: 'text-[#F9FAFB]' },
          { label: 'Max', value: `${Math.round(appData.maxMs).toLocaleString()} ms`, tone: 'text-[#9CA3AF]' },
        ].map((item) => (
          <div key={item.label} className="min-w-0">
            <div className="text-[9.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              {item.label}
            </div>
            <div className={`metric-num font-semibold ${item.tone}`}>{item.value}</div>
          </div>
        ))}
      </div>

      {/* Clickable Legend Strip (when Legend By = Application / Scenario / Transaction) */}
      {isStackedLegend && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[#1F2937]/70 bg-[#0B0F19]/25 px-4 py-2 text-[10.5px]">
          <span className="mr-1 text-[9.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
            Legend ({legendBy === 'app' ? 'Application' : legendBy === 'scenario' ? 'Scenario' : 'Transaction'}):
          </span>
          {legendSeries.map((s) => {
            const off = hiddenKeys.has(s.key);
            return (
              <button
                key={s.key}
                type="button"
                onClick={() => toggleLegendKey(s.key)}
                className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 transition-opacity ${
                  off
                    ? 'border-[#1F2937] bg-transparent text-[#6B7280] line-through opacity-50'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#D1D5DB] hover:border-[#374151]'
                }`}
                title="Click to toggle series visibility"
              >
                <span
                  className="h-2 w-2 shrink-0 rounded-sm"
                  style={{ backgroundColor: s.color }}
                />
                <span className="max-w-[200px] truncate">{s.label}</span>
              </button>
            );
          })}
          {hiddenKeys.size > 0 && (
            <button
              type="button"
              onClick={() => setHiddenKeys(new Set())}
              className="ml-1 text-[10px] font-medium text-[#22D3EE] hover:underline"
            >
              Show all
            </button>
          )}
        </div>
      )}

      {/* Histogram Chart Body */}
      <div className={hasBaselines && layoutMode === 'side-by-side' ? 'px-2 pb-3 pt-1' : 'p-4'}>
        {hasBaselines && layoutMode === 'side-by-side' ? (
          <div className="flex flex-nowrap overflow-x-auto divide-x divide-[#1F2937] rounded-md border border-[#1F2937]/80 bg-[#0B0F19]/35">
            <SingleHistogramPanel
              testIdLabel={currentLabel}
              isCurrent={true}
              subtitle={`${appData.totalSamples.toLocaleString()} tx · P50 ${Math.round(appData.p50Ms)}ms · P95 ${Math.round(appData.p95Ms)}ms`}
              color="#06B6D4"
              bins={appData.bins}
              p95Ms={appData.p95Ms}
              slaP95Ms={slaP95Ms}
              rtSlaEnabled={rtSlaEnabled}
              yMode={yMode}
              yMax={sharedYAxis.max}
              yTicks={sharedYAxis.ticks}
              showYAxis={true}
              theme={theme}
              useSlaBarColors={!isStackedLegend}
              legendSeries={legendSeries}
              hiddenKeys={hiddenKeys}
            />
            {baselines.map((b, bIdx) => {
              const deltaP95Pct =
                b.p95Ms > 0 ? ((appData.p95Ms - b.p95Ms) / b.p95Ms) * 100 : null;
              return (
                <SingleHistogramPanel
                  key={b.runId}
                  testIdLabel={b.label}
                  isCurrent={false}
                  deltaP95Pct={deltaP95Pct}
                  subtitle={`${b.totalSamples.toLocaleString()} tx · P50 ${Math.round(b.p50Ms)}ms · P95 ${Math.round(b.p95Ms)}ms`}
                  color={BASELINE_COLORS[bIdx % BASELINE_COLORS.length]}
                  bins={b.bins}
                  p95Ms={b.p95Ms}
                  slaP95Ms={slaP95Ms}
                  rtSlaEnabled={rtSlaEnabled}
                  yMode={yMode}
                  yMax={sharedYAxis.max}
                  yTicks={sharedYAxis.ticks}
                  showYAxis={false}
                  theme={theme}
                  useSlaBarColors={false}
                  legendSeries={legendSeries}
                  hiddenKeys={hiddenKeys}
                />
              );
            })}
          </div>
        ) : !hasBaselines && isStackedLegend ? (
          <div className="h-[340px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={singleRunStackedData}
                margin={{ top: 14, right: 20, left: 6, bottom: 8 }}
                barCategoryGap="8%"
              >
                <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                <XAxis
                  dataKey="label"
                  interval={appData.bins.length > 36 ? Math.floor(appData.bins.length / 22) : 0}
                  height={xAxisHeight}
                  axisLine={{ stroke: gridStroke }}
                  tickLine={false}
                  tick={(props: { x?: number; y?: number; payload?: { value?: string | number } }) => {
                    const x = Number(props.x ?? 0);
                    const y = Number(props.y ?? 0);
                    const full = String(props.payload?.value ?? '');
                    const display = full.length > 18 ? `${full.slice(0, 16)}…` : full;
                    return (
                      <g transform={`translate(${x},${y})`}>
                        <title>{full}</title>
                        <text
                          x={0}
                          y={0}
                          dx={-6}
                          dy={3}
                          textAnchor="end"
                          fill={tickFill}
                          fontSize={9.5}
                          fontFamily="JetBrains Mono, monospace"
                          transform="rotate(-90)"
                        >
                          {display}
                        </text>
                      </g>
                    );
                  }}
                  label={{
                    value: 'Response Time (ms)',
                    position: 'insideBottom',
                    offset: -2,
                    fill: tickFill,
                    fontSize: 10,
                    fontWeight: 600,
                  }}
                />
                <YAxis
                  domain={[0, sharedYAxis.max]}
                  ticks={sharedYAxis.ticks}
                  tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                  axisLine={false}
                  tickLine={false}
                  width={54}
                  tickFormatter={(v) =>
                    yMode === 'pct'
                      ? `${Number(v).toFixed(0)}%`
                      : v >= 1000
                      ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k`
                      : String(v)
                  }
                  label={{
                    value: yMode === 'pct' ? 'Share (%)' : 'Transactions',
                    angle: -90,
                    position: 'insideLeft',
                    offset: 6,
                    fill: tickFill,
                    fontSize: 10.5,
                    style: { textAnchor: 'middle' },
                  }}
                />
                <Tooltip
                  cursor={{ fill: isLight ? 'rgba(15,23,42,0.05)' : 'rgba(255,255,255,0.05)' }}
                  content={({ active, payload }) => {
                    if (!active || !payload || payload.length === 0) return null;
                    const raw = payload[0].payload as Record<string, unknown>;
                    const bin = (raw.__bin || raw) as HistogramBin;
                    const items = visibleLegendSeries
                      .map((s) => ({
                        ...s,
                        count: bin.breakdown?.[s.key] ?? 0,
                        pct: bin.breakdownPct?.[s.key] ?? 0,
                      }))
                      .filter((x) => x.count > 0)
                      .sort((a, b) => b.count - a.count);
                    return (
                      <div
                        className="rounded-md border px-3 py-2 text-xs shadow-lg min-w-[210px]"
                        style={{
                          backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                          borderColor: isLight ? '#CBD5E1' : '#374151',
                          color: isLight ? '#0F172A' : '#F9FAFB',
                        }}
                      >
                        <div className="metric-num font-semibold text-[#06B6D4]">
                          {bin.isOverflow
                            ? `≥ ${bin.binStart.toLocaleString()} ms`
                            : `${bin.binStart.toLocaleString()} – ${bin.binEnd?.toLocaleString()} ms`}
                        </div>
                        <div className="mt-1 space-y-0.5 text-[11px]">
                          <div className="flex justify-between gap-4">
                            <span className="opacity-75">Total:</span>
                            <strong className="metric-num">
                              {bin.count.toLocaleString()} ({bin.pct.toFixed(1)}%)
                            </strong>
                          </div>
                          {items.length > 0 && (
                            <div className="mt-1 space-y-0.5 border-t border-[#1F2937]/40 pt-1">
                              {items.map((it) => (
                                <div key={it.key} className="flex items-center justify-between gap-3">
                                  <span className="inline-flex items-center gap-1.5 min-w-0">
                                    <span
                                      className="h-2 w-2 shrink-0 rounded-sm"
                                      style={{ backgroundColor: it.color }}
                                    />
                                    <span className="max-w-[180px] truncate">{it.label}</span>
                                  </span>
                                  <strong className="metric-num shrink-0">
                                    {yMode === 'pct'
                                      ? `${it.pct.toFixed(1)}%`
                                      : it.count.toLocaleString()}
                                  </strong>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  }}
                />
                {p95BinLabel && (
                  <ReferenceLine
                    x={p95BinLabel}
                    stroke="#F59E0B"
                    strokeDasharray="4 4"
                    strokeWidth={1.5}
                    label={{
                      value: `P95 (${Math.round(appData.p95Ms).toLocaleString()}ms)`,
                      position: 'top',
                      fill: '#F59E0B',
                      fontSize: 10,
                    }}
                  />
                )}
                {visibleLegendSeries.map((s) => (
                  <Bar
                    key={s.key}
                    stackId="hist"
                    dataKey={s.key}
                    name={s.label}
                    fill={s.color}
                    isAnimationActive={false}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        ) : (
          <div className="h-[340px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={mergedData}
                margin={{ top: 14, right: 20, left: 6, bottom: 8 }}
                barCategoryGap={hasBaselines ? '12%' : '8%'}
                barGap={2}
              >
                <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                <XAxis
                  dataKey="label"
                  interval={appData.bins.length > 36 ? Math.floor(appData.bins.length / 22) : 0}
                  height={xAxisHeight}
                  axisLine={{ stroke: gridStroke }}
                  tickLine={false}
                  tick={(props: { x?: number; y?: number; payload?: { value?: string | number } }) => {
                    const x = Number(props.x ?? 0);
                    const y = Number(props.y ?? 0);
                    const full = String(props.payload?.value ?? '');
                    const display = full.length > 18 ? `${full.slice(0, 16)}…` : full;
                    return (
                      <g transform={`translate(${x},${y})`}>
                        <title>{full}</title>
                        <text
                          x={0}
                          y={0}
                          dx={-6}
                          dy={3}
                          textAnchor="end"
                          fill={tickFill}
                          fontSize={9.5}
                          fontFamily="JetBrains Mono, monospace"
                          transform="rotate(-90)"
                        >
                          {display}
                        </text>
                      </g>
                    );
                  }}
                  label={{
                    value: 'Response Time (ms)',
                    position: 'insideBottom',
                    offset: -2,
                    fill: tickFill,
                    fontSize: 10,
                    fontWeight: 600,
                  }}
                />
                <YAxis
                  tick={{
                    fill: tickFill,
                    fontSize: 10,
                    fontFamily: 'JetBrains Mono, monospace',
                  }}
                  axisLine={false}
                  tickLine={false}
                  width={54}
                  tickFormatter={(v) =>
                    yMode === 'pct'
                      ? `${Number(v).toFixed(0)}%`
                      : v >= 1000
                      ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k`
                      : String(v)
                  }
                  label={{
                    value: yMode === 'pct' ? 'Share (%)' : 'Transactions',
                    angle: -90,
                    position: 'insideLeft',
                    offset: 6,
                    fill: tickFill,
                    fontSize: 10.5,
                    style: { textAnchor: 'middle' },
                  }}
                />
                {hasBaselines && <Legend wrapperStyle={{ fontSize: 11, paddingTop: 4 }} />}
                <Tooltip
                  cursor={{ fill: isLight ? 'rgba(15,23,42,0.05)' : 'rgba(255,255,255,0.05)' }}
                  content={({ active, payload }) => {
                    if (!active || !payload || payload.length === 0) return null;
                    const row = payload[0].payload as Record<string, unknown>;
                    const curBin = row.currentBin as HistogramBin;
                    return (
                      <div
                        className="rounded-md border px-3 py-2 text-xs shadow-lg min-w-[210px]"
                        style={{
                          backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                          borderColor: isLight ? '#CBD5E1' : '#374151',
                          color: isLight ? '#0F172A' : '#F9FAFB',
                        }}
                      >
                        <div className="metric-num font-semibold text-[#06B6D4]">
                          {curBin.isOverflow
                            ? `≥ ${curBin.binStart.toLocaleString()} ms`
                            : `${curBin.binStart.toLocaleString()} – ${curBin.binEnd?.toLocaleString()} ms`}
                        </div>
                        <div className="mt-1.5 space-y-1 text-[11px]">
                          <div className="flex items-center justify-between gap-4">
                            <span className="inline-flex items-center gap-1.5">
                              <span className="h-2 w-2 rounded-full bg-[#06B6D4]" />
                              <span>Current ({currentLabel})</span>
                            </span>
                            <strong className="metric-num">
                              {curBin.count.toLocaleString()} ({curBin.pct.toFixed(1)}%)
                            </strong>
                          </div>
                          {!hasBaselines && (
                            <>
                              <div className="flex justify-between gap-4 opacity-80">
                                <span>Cumulative:</span>
                                <strong className="metric-num">
                                  {curBin.cumulativePct.toFixed(2)}%
                                </strong>
                              </div>
                              {curBin.errorCount > 0 && (
                                <div className="flex justify-between gap-4 text-[#EF4444]">
                                  <span>Failed Samples:</span>
                                  <strong className="metric-num">
                                    {curBin.errorCount.toLocaleString()}
                                  </strong>
                                </div>
                              )}
                            </>
                          )}
                          {baselines.map((b, bIdx) => {
                            const bBin = row[`baseBin_${bIdx}`] as HistogramBin | null;
                            if (!bBin) return null;
                            const diffCount = curBin.count - bBin.count;
                            const diffPct = curBin.pct - bBin.pct;
                            return (
                              <div
                                key={b.runId}
                                className="flex items-center justify-between gap-4 border-t border-[#1F2937]/40 pt-1"
                              >
                                <span className="inline-flex items-center gap-1.5">
                                  <span
                                    className="h-2 w-2 rounded-full"
                                    style={{
                                      backgroundColor:
                                        BASELINE_COLORS[bIdx % BASELINE_COLORS.length],
                                    }}
                                  />
                                  <span>{b.label}</span>
                                </span>
                                <span className="metric-num text-right">
                                  <strong>{bBin.count.toLocaleString()}</strong> (
                                  {bBin.pct.toFixed(1)}%){' '}
                                  <span className="opacity-75">
                                    {yMode === 'pct'
                                      ? `[${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(1)}pp]`
                                      : `[${diffCount >= 0 ? '+' : ''}${diffCount.toLocaleString()}]`}
                                  </span>
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  }}
                />
                {p95BinLabel && (
                  <ReferenceLine
                    x={p95BinLabel}
                    stroke="#F59E0B"
                    strokeDasharray="4 4"
                    strokeWidth={1.5}
                    label={{
                      value: `P95 (${Math.round(appData.p95Ms).toLocaleString()}ms)`,
                      position: 'top',
                      fill: '#F59E0B',
                      fontSize: 10,
                    }}
                  />
                )}
                {slaBinLabel && slaBinLabel !== p95BinLabel && (
                  <ReferenceLine
                    x={slaBinLabel}
                    stroke="#EF4444"
                    strokeDasharray="5 3"
                    strokeWidth={1.5}
                    label={{
                      value: `SLA (${slaP95Ms.toLocaleString()}ms)`,
                      position: 'top',
                      fill: '#EF4444',
                      fontSize: 10,
                    }}
                  />
                )}
                <Bar
                  dataKey="current"
                  name={`Current (${currentLabel})`}
                  fill="#06B6D4"
                  radius={[3, 3, 0, 0]}
                  isAnimationActive={false}
                >
                  {!hasBaselines &&
                    appData.bins.map((bin, idx) => (
                      <Cell key={`cell-${idx}`} fill={getSingleBarColor(bin)} />
                    ))}
                </Bar>
                {baselines.map((b, bIdx) => (
                  <Bar
                    key={b.runId}
                    dataKey={`base_${bIdx}`}
                    name={`Base ${b.label}`}
                    fill={BASELINE_COLORS[bIdx % BASELINE_COLORS.length]}
                    radius={[3, 3, 0, 0]}
                    isAnimationActive={false}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}

        {/* Legend Footer */}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-[#9CA3AF]">
          <div className="flex flex-wrap items-center gap-3">
            {!hasBaselines ? (
              <>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-sm bg-[#06B6D4]" />
                  {rtSlaEnabled
                    ? `Within SLA (≤ ${slaP95Ms.toLocaleString()} ms)`
                    : 'Response Time Bin'}
                </span>
                {rtSlaEnabled && (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-sm bg-[#EF4444]" />
                    Above SLA (&gt; {slaP95Ms.toLocaleString()} ms)
                  </span>
                )}
                {appData.hasOverflow && (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-sm bg-[#F59E0B]" />
                    Overflow Tail (≥ {appData.effectiveMaxMs.toLocaleString()} ms)
                  </span>
                )}
              </>
            ) : (
              <span>
                {1 + baselines.length} Test IDs · Aligned X-axis (0 –{' '}
                {appData.effectiveMaxMs.toLocaleString()} ms
                {appData.hasOverflow ? ' + overflow' : ''})
                {layoutMode === 'side-by-side' ? ' · Shared Y-axis' : ''}
              </span>
            )}
          </div>
          <span className="metric-num">
            {appData.bins.length} bins · X: Response Time (ms) · Y:{' '}
            {yMode === 'pct' ? 'Share (%)' : 'Transaction Count'}
          </span>
        </div>
      </div>
      {footerContent}
    </div>
  );
};

function matchesLocalMulti(val: string | undefined, f: MultiFilterState): boolean {
  if (f.values.length === 0) return true;
  const hit = f.values.includes(val || '');
  return f.mode === 'include' ? hit : !hit;
}

function describeLocalScope(
  appF: MultiFilterState,
  scenF: MultiFilterState,
  epF: MultiFilterState
): string {
  const parts: string[] = [];
  const fmt = (label: string, f: MultiFilterState) => {
    if (f.values.length === 0) return null;
    const prefix = f.mode === 'exclude' ? 'Excl. ' : '';
    if (f.values.length === 1) return `${prefix}${f.values[0]}`;
    return `${prefix}${f.values.length} ${label}`;
  };
  const a = fmt('Apps', appF);
  const s = fmt('Scenarios', scenF);
  const e = fmt('Transactions', epF);
  if (a) parts.push(a);
  if (s) parts.push(s);
  if (e) parts.push(e);
  return parts.length > 0 ? parts.join(' · ') : 'All Applications';
}

export const DiagnosticChartsView: React.FC<DiagnosticChartsViewProps> = ({
  run,
  baselineRuns,
  theme,
  savedChartCount,
  onChartSaved,
  onOpenCustomCharts,
}) => {
  const [activeTab, setActiveTab] = useState<
    | 'histogram'
    | 'throughput'
    | 'rt-over-time'
    | 'latency-breakdown'
    | 'scalability'
    | 'percentiles'
    | 'errors-over-time'
    | 'top-bottlenecks'
    | 'network-payload'
  >('histogram');
  const [localAppFilter, setLocalAppFilter] = useState<MultiFilterState>(EMPTY_MULTI_FILTER);
  const [localScenarioFilter, setLocalScenarioFilter] = useState<MultiFilterState>(EMPTY_MULTI_FILTER);
  const [localEndpointFilter, setLocalEndpointFilter] = useState<MultiFilterState>(EMPTY_MULTI_FILTER);
  const [binMs, setBinMs] = useState<number>(250);
  const [customBinInput, setCustomBinInput] = useState<string>('250');
  const [capMode, setCapMode] = useState<'auto' | 'sla2x' | 'none'>('auto');
  const [layoutMode, setLayoutMode] = useState<'side-by-side' | 'grouped'>('side-by-side');
  const [yMode, setYMode] = useState<'count' | 'pct'>('count');
  const [legendBy, setLegendBy] = useState<LegendByMode>('testId');
  const [selectedApp, setSelectedApp] = useState<string>('ALL');
  const [customTitle, setCustomTitle] = useState<string>('');
  const [savingChart, setSavingChart] = useState<boolean>(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [histogram, setHistogram] = useState<DiagnosticHistogramPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLocalAppFilter(EMPTY_MULTI_FILTER);
    setLocalScenarioFilter(EMPTY_MULTI_FILTER);
    setLocalEndpointFilter(EMPTY_MULTI_FILTER);
    setSelectedApp('ALL');
  }, [run.id]);

  const availableApps = useMemo(() => {
    const names = (run.apps || []).map((a) => a.appName);
    if (names.length > 0) return [...new Set(names)];
    return [...new Set(run.endpoints.map((e) => e.appName).filter((x): x is string => Boolean(x)))];
  }, [run.apps, run.endpoints]);

  const availableScenarios = useMemo(() => {
    const scs = (run.scenarios || []).filter((s) => matchesLocalMulti(s.appName, localAppFilter));
    return [...new Set(scs.map((s) => s.scenario))];
  }, [run.scenarios, localAppFilter]);

  const availableEndpoints = useMemo(() => {
    const eps = run.endpoints.filter(
      (e) =>
        matchesLocalMulti(e.appName, localAppFilter) &&
        matchesLocalMulti(e.scenario, localScenarioFilter)
    );
    return [...new Set(eps.map((e) => e.endpoint))];
  }, [run.endpoints, localAppFilter, localScenarioFilter]);

  const baselineIdsKey = useMemo(
    () =>
      baselineRuns
        .filter((b) => b.source === 'duckdb-vault')
        .map((b) => b.id)
        .join(','),
    [baselineRuns]
  );

  const filterSig = useMemo(
    () => JSON.stringify({ localAppFilter, localScenarioFilter, localEndpointFilter }),
    [localAppFilter, localScenarioFilter, localEndpointFilter]
  );

  useEffect(() => {
    if (run.source !== 'duckdb-vault') {
      setHistogram(null);
      setError('Response Time Histogram requires a DuckDB Vault run.');
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    const loadHistogram = async () => {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams();
        params.set('binMs', String(binMs));
        params.set('capMode', capMode);
        params.set('legendBy', legendBy);
        if (baselineIdsKey) {
          params.set('baselineIds', baselineIdsKey);
        }
        if (localAppFilter.values.length > 0) {
          params.set('appMode', localAppFilter.mode);
          params.set('apps', JSON.stringify(localAppFilter.values));
        }
        if (localScenarioFilter.values.length > 0) {
          params.set('scenarioMode', localScenarioFilter.mode);
          params.set('scenarios', JSON.stringify(localScenarioFilter.values));
        }
        if (localEndpointFilter.values.length > 0) {
          params.set('endpointMode', localEndpointFilter.mode);
          params.set('endpoints', JSON.stringify(localEndpointFilter.values));
        }
        const res = await fetch(
          `/api/runs/${encodeURIComponent(run.id)}/histogram?${params.toString()}`,
          { signal: controller.signal }
        );
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok || !data.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        const payload: DiagnosticHistogramPayload = {
          runId: data.runId,
          baselineRunIds: Array.isArray(data.baselineRunIds) ? data.baselineRunIds : [],
          binMs: data.binMs,
          capMode: data.capMode,
          legendBy: data.legendBy || legendBy,
          apps: Array.isArray(data.apps) ? data.apps : [],
        };
        setHistogram(payload);
      } catch (err: unknown) {
        if (cancelled) return;
        if ((err as { name?: string })?.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Failed to load histogram.');
        setHistogram(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    loadHistogram();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [run.id, run.source, baselineIdsKey, binMs, capMode, legendBy, filterSig]);

  const applyCustomBin = () => {
    const parsed = Math.round(Number(customBinInput));
    if (Number.isFinite(parsed) && parsed >= 10 && parsed <= 10000) {
      setBinMs(parsed);
      setCustomBinInput(String(parsed));
    } else {
      setCustomBinInput(String(binMs));
    }
  };

  const appNames = useMemo(
    () => (histogram?.apps || []).map((a) => a.appName),
    [histogram]
  );

  const visibleApps = useMemo(() => {
    if (!histogram) return [];
    if (selectedApp === 'ALL') return histogram.apps;
    return histogram.apps.filter((a) => a.appName === selectedApp);
  }, [histogram, selectedApp]);

  const anyBaselinesLoaded = useMemo(
    () =>
      baselineRuns.length > 0 ||
      (histogram?.apps || []).some((a) => (a.baselines?.length ?? 0) > 0),
    [baselineRuns.length, histogram]
  );

  const localScopeLabel = useMemo(
    () => describeLocalScope(localAppFilter, localScenarioFilter, localEndpointFilter),
    [localAppFilter, localScenarioFilter, localEndpointFilter]
  );

  const suggestedTitle = useMemo(() => {
    const scopePart =
      selectedApp !== 'ALL'
        ? selectedApp
        : visibleApps.length === 1
        ? visibleApps[0].appName
        : localScopeLabel;
    return `${scopePart} — Response Time Histogram (${binMs} ms bins)`;
  }, [selectedApp, visibleApps, localScopeLabel, binMs]);

  const handleSaveToCustomCharts = async () => {
    if (!histogram || visibleApps.length === 0) return;
    setSavingChart(true);
    setSavedNotice(null);
    try {
      const filteredPayload: DiagnosticHistogramPayload = {
        ...histogram,
        apps: visibleApps,
      };
      const titleToSave = customTitle.trim() || suggestedTitle;
      const res = await fetch('/api/diagnostic-charts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runId: run.id,
          chartType: 'histogram',
          title: titleToSave,
          scopeLabel: localScopeLabel,
          config: {
            binMs: histogram.binMs,
            capMode: histogram.capMode,
            layoutMode,
            yMode,
            legendBy: histogram.legendBy || legendBy,
            baselineRunIds: histogram.baselineRunIds || [],
            selectedApp,
          },
          data: filteredPayload,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      onChartSaved(data.chart, Boolean(data.showInReport));
      setCustomTitle('');
      setSavedNotice(`Added "${titleToSave}" to Additional Charts`);
      window.setTimeout(() => setSavedNotice(null), 4000);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save custom chart.');
    } finally {
      setSavingChart(false);
    }
  };

  const rtSlaEnabled = run.sla.rtEnabled !== false;
  const currentLabel = shortRunCode(run);

  return (
    <div className="space-y-3">
      {/* Independent Local Chart Scope Filter Bar (Decoupled from Global Filter Bar) */}
      <div className="space-y-1">
        <div className="flex items-center justify-between px-1 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
          <span>Independent Chart Scope (Does not affect Overview or Global Filters)</span>
          <span className="text-[#22D3EE]">{localScopeLabel}</span>
        </div>
        <GlobalFilterBar
          apps={availableApps}
          scenarios={availableScenarios}
          endpoints={availableEndpoints}
          appFilter={localAppFilter}
          scenarioFilter={localScenarioFilter}
          endpointFilter={localEndpointFilter}
          onChangeAppFilter={setLocalAppFilter}
          onChangeScenarioFilter={setLocalScenarioFilter}
          onChangeEndpointFilter={setLocalEndpointFilter}
          onReset={() => {
            setLocalAppFilter(EMPTY_MULTI_FILTER);
            setLocalScenarioFilter(EMPTY_MULTI_FILTER);
            setLocalEndpointFilter(EMPTY_MULTI_FILTER);
            setSelectedApp('ALL');
          }}
        />
      </div>

      {/* Header & Diagnostic Tab Switcher */}
      <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              {activeTab === 'throughput' ? (
                <Activity className="h-4 w-4 text-[#06B6D4]" />
              ) : activeTab === 'rt-over-time' ? (
                <TrendingUp className="h-4 w-4 text-[#06B6D4]" />
              ) : (
                <BarChart2 className="h-4 w-4 text-[#06B6D4]" />
              )}
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                Diagnostic Charts —{' '}
                {activeTab === 'throughput'
                  ? 'Throughput'
                  : activeTab === 'rt-over-time'
                  ? 'Response Time Over Time'
                  : activeTab === 'latency-breakdown'
                  ? 'Latency Breakdown'
                  : activeTab === 'scalability'
                  ? 'Scalability (Knee of the Curve)'
                  : activeTab === 'percentiles'
                  ? 'Percentile Profile (P10–P99.9)'
                  : activeTab === 'errors-over-time'
                  ? 'Errors & HTTP Status Over Time'
                  : activeTab === 'top-bottlenecks'
                  ? 'Top Bottlenecks (Pareto)'
                  : activeTab === 'network-payload'
                  ? 'Network & Payload Over Time'
                  : 'Response Time Histogram'}
              </h2>
              <span className="inline-flex items-center gap-1 rounded border border-[#10B981]/35 bg-[#10B981]/10 px-1.5 py-0.5 text-[10px] font-semibold text-[#34D399]">
                <ShieldCheck className="h-3 w-3" />
                Admin Workbench
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-[#9CA3AF]">
              Ready-to-use diagnostic charts with independent local scope filters and multi-baseline comparison. Pin any chart to{' '}
              <strong className="text-[#D1D5DB]">Additional Charts</strong> to include it in your report.
            </p>
          </div>

          <button
            type="button"
            onClick={onOpenCustomCharts}
            className="inline-flex items-center gap-1.5 rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-[11px] font-medium text-[#22D3EE] hover:border-[#06B6D4]/50 transition-colors"
          >
            <span>Open Additional Charts ({savedChartCount})</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Diagnostic Chart Tabs */}
        <div className="flex flex-wrap items-center gap-1.5 border-t border-[#1F2937]/80 pt-2.5">
          <button
            type="button"
            onClick={() => setActiveTab('histogram')}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'histogram'
                ? 'border-[#06B6D4]/60 bg-[#06B6D4]/15 text-[#22D3EE]'
                : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
            }`}
          >
            <BarChart2 className="h-3.5 w-3.5" />
            <span>Response Time Histogram</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('throughput')}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'throughput'
                ? 'border-[#06B6D4]/60 bg-[#06B6D4]/15 text-[#22D3EE]'
                : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
            }`}
          >
            <Activity className="h-3.5 w-3.5" />
            <span>Throughput</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('rt-over-time')}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'rt-over-time'
                ? 'border-[#06B6D4]/60 bg-[#06B6D4]/15 text-[#22D3EE]'
                : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
            }`}
          >
            <TrendingUp className="h-3.5 w-3.5" />
            <span>Response Time Over Time</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('latency-breakdown')}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'latency-breakdown'
                ? 'border-[#06B6D4]/60 bg-[#06B6D4]/15 text-[#22D3EE]'
                : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            <span>Latency Breakdown</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('scalability')}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'scalability'
                ? 'border-[#06B6D4]/60 bg-[#06B6D4]/15 text-[#22D3EE]'
                : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
            }`}
          >
            <Gauge className="h-3.5 w-3.5" />
            <span>Scalability (Knee)</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('percentiles')}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'percentiles'
                ? 'border-[#06B6D4]/60 bg-[#06B6D4]/15 text-[#22D3EE]'
                : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>Percentile Profile</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('errors-over-time')}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'errors-over-time'
                ? 'border-[#06B6D4]/60 bg-[#06B6D4]/15 text-[#22D3EE]'
                : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
            }`}
          >
            <AlertTriangle className="h-3.5 w-3.5" />
            <span>Errors & HTTP Status</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('top-bottlenecks')}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'top-bottlenecks'
                ? 'border-[#06B6D4]/60 bg-[#06B6D4]/15 text-[#22D3EE]'
                : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
            }`}
          >
            <Flame className="h-3.5 w-3.5" />
            <span>Top Bottlenecks</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('network-payload')}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors ${
              activeTab === 'network-payload'
                ? 'border-[#06B6D4]/60 bg-[#06B6D4]/15 text-[#22D3EE]'
                : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
            }`}
          >
            <Network className="h-3.5 w-3.5" />
            <span>Network & Payload</span>
          </button>
        </div>

        {activeTab === 'histogram' && (
          <>
            {/* Bin Size, Outlier Cap, Layout, Y-Axis & App Controls */}
            <div className="flex flex-wrap items-center gap-3 border-t border-[#1F2937]/80 pt-3 text-xs">
          {/* Bin Size Presets + Custom ms */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Bin Size (ms):
            </span>
            {BIN_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  setBinMs(preset);
                  setCustomBinInput(String(preset));
                }}
                className={`metric-num rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                  binMs === preset
                    ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                }`}
              >
                {preset}
              </button>
            ))}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                applyCustomBin();
              }}
              className="inline-flex items-center gap-1"
            >
              <input
                type="number"
                min={10}
                max={10000}
                step={10}
                value={customBinInput}
                onChange={(e) => setCustomBinInput(e.target.value)}
                onBlur={applyCustomBin}
                className="metric-num w-[72px] rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[11px] text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                aria-label="Custom bin width in milliseconds"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[11px] font-medium text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
                title="Apply custom bin size (10–10,000 ms)"
              >
                <RefreshCw className="h-3 w-3" />
                Apply
              </button>
            </form>
          </div>

          {/* X-Axis Outlier Cap */}
          <div className="flex items-center gap-1.5">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              X-Axis Cap:
            </span>
            {(
              [
                { id: 'auto', label: 'Auto (P99)' },
                { id: 'sla2x', label: 'SLA × 2' },
                { id: 'none', label: 'No Cap' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setCapMode(opt.id)}
                className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                  capMode === opt.id
                    ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Layout Mode Toggle (Side-by-Side Shared Y vs Grouped) when baselines are active */}
          {anyBaselinesLoaded && (
            <div className="flex items-center gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                Compare:
              </span>
              <button
                type="button"
                onClick={() => setLayoutMode('side-by-side')}
                className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                  layoutMode === 'side-by-side'
                    ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                }`}
                title="Separate side-by-side graphs per Test ID sharing the same Y-axis"
              >
                <Columns2 className="h-3 w-3" />
                Side-by-Side
              </button>
              <button
                type="button"
                onClick={() => setLayoutMode('grouped')}
                className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                  layoutMode === 'grouped'
                    ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                }`}
                title="Side-by-side grouped bars on a single shared chart"
              >
                <Layers className="h-3 w-3" />
                Grouped
              </button>
            </div>
          )}

          {/* Y-Axis Metric Toggle (Count vs % Share) */}
          <div className="flex items-center gap-1.5">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Y-Axis:
            </span>
            {(
              [
                { id: 'count', label: 'Count' },
                { id: 'pct', label: '% Share' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setYMode(opt.id)}
                className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                  yMode === opt.id
                    ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Legend By (Color / Stack Dimension) */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Legend By:
            </span>
            {(
              [
                { id: 'testId', label: 'Test ID' },
                { id: 'app', label: 'Application' },
                { id: 'scenario', label: 'Scenario' },
                { id: 'transaction', label: 'Transaction' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setLegendBy(opt.id)}
                className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                  legendBy === opt.id
                    ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Application Selector (when multiple apps exist) */}
          {appNames.length > 1 && (
            <div className="flex items-center gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                Application:
              </span>
              <select
                value={selectedApp}
                onChange={(e) => setSelectedApp(e.target.value)}
                className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[11px] text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
              >
                <option value="ALL">All Applications ({appNames.length})</option>
                {appNames.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {/* Save / Pin to Custom Charts Bar */}
        <div className="flex flex-wrap items-center gap-2 border-t border-[#1F2937]/80 pt-3">
          <input
            type="text"
            value={customTitle}
            onChange={(e) => setCustomTitle(e.target.value)}
            placeholder={suggestedTitle}
            className="min-w-[260px] flex-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
            aria-label="Custom chart title"
          />
          <button
            type="button"
            disabled={savingChart || loading || visibleApps.length === 0}
            onClick={handleSaveToCustomCharts}
            className="inline-flex items-center gap-1.5 rounded border border-[#06B6D4]/50 bg-[#06B6D4]/15 px-3 py-1.5 text-xs font-semibold text-[#22D3EE] hover:bg-[#06B6D4]/25 disabled:opacity-45 transition-colors"
          >
            {savingChart ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <PlusCircle className="h-3.5 w-3.5" />
            )}
            <span>Add to Additional Charts</span>
          </button>
          {savedNotice && (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#34D399]">
              <Check className="h-3.5 w-3.5" />
              {savedNotice}
            </span>
          )}
        </div>
          </>
        )}
      </div>

      {activeTab === 'throughput' ? (
        <ThroughputDiagnosticTab
          run={run}
          baselineRuns={baselineRuns}
          theme={theme}
          localAppFilter={localAppFilter}
          localScenarioFilter={localScenarioFilter}
          localEndpointFilter={localEndpointFilter}
          localScopeLabel={localScopeLabel}
          onChartSaved={onChartSaved}
        />
      ) : activeTab === 'rt-over-time' ? (
        <RtOverTimeDiagnosticTab
          run={run}
          baselineRuns={baselineRuns}
          theme={theme}
          localAppFilter={localAppFilter}
          localScenarioFilter={localScenarioFilter}
          localEndpointFilter={localEndpointFilter}
          localScopeLabel={localScopeLabel}
          onChartSaved={onChartSaved}
        />
      ) : activeTab === 'latency-breakdown' ||
        activeTab === 'scalability' ||
        activeTab === 'percentiles' ||
        activeTab === 'errors-over-time' ||
        activeTab === 'top-bottlenecks' ||
        activeTab === 'network-payload' ? (
        <AdvancedDiagnosticTab
          key={activeTab}
          kind={activeTab}
          run={run}
          baselineRuns={baselineRuns}
          theme={theme}
          localAppFilter={localAppFilter}
          localScenarioFilter={localScenarioFilter}
          localEndpointFilter={localEndpointFilter}
          localScopeLabel={localScopeLabel}
          onChartSaved={onChartSaved}
        />
      ) : loading ? (
        <div className="flex items-center justify-center gap-2 rounded-lg border border-[#1F2937] bg-[#111827] py-16 text-xs text-[#9CA3AF]">
          <Loader2 className="h-4 w-4 animate-spin text-[#06B6D4]" />
          Computing aligned {binMs} ms response-time histogram from DuckDB...
        </div>
      ) : error ? (
        <div className="flex items-center gap-2 rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 px-4 py-4 text-xs text-[#FCA5A5]">
          <AlertCircle className="h-4 w-4 shrink-0 text-[#EF4444]" />
          <span>{error}</span>
        </div>
      ) : visibleApps.length === 0 ? (
        <div className="rounded-lg border border-[#1F2937] bg-[#111827] px-4 py-12 text-center text-xs text-[#9CA3AF]">
          No transaction samples found in the selected local scope to build a histogram.
        </div>
      ) : (
        <div className="space-y-3">
          {visibleApps.map((appData) => (
            <AppHistogramCard
              key={appData.appName}
              appData={appData}
              currentLabel={currentLabel}
              binMs={histogram?.binMs ?? binMs}
              slaP95Ms={run.sla.p95Ms}
              rtSlaEnabled={rtSlaEnabled}
              layoutMode={layoutMode}
              yMode={yMode}
              legendBy={histogram?.legendBy || legendBy}
              theme={theme}
              scopeBadge={localScopeLabel !== 'All Applications' ? localScopeLabel : undefined}
            />
          ))}
        </div>
      )}
    </div>
  );
};
