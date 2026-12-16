import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AreaChart as AreaChartIcon,
  Camera,
  Check,
  Clock,
  Columns2,
  Layers,
  LineChart as LineChartIcon,
  Loader2,
  PlusCircle,
  RefreshCw,
  ScatterChart as ScatterChartIcon,
  TrendingUp,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
  ZAxis,
} from 'recharts';
import { MultiFilterState } from './MultiSelectFilter';
import { PerformanceTestRun } from '../types/performance';
import { copyChartContainerAsPng } from '../utils/chartExport';
import {
  AppRtOverTimeData,
  BaselineAppRtOverTimeData,
  DiagnosticRtOverTimePayload,
  LegendSeriesItem,
  RtGranularityMode,
  RtLegendByMode,
  RtMetricKey,
  RtOverTimeBucketPoint,
  RtRawScatterPoint,
  RtYCapMode,
  SavedDiagnosticChart,
  ThroughputCompareMode,
  ThroughputXMode,
} from '../utils/offlineData';

const BUCKET_PRESETS = [
  { secs: 10, label: '10s' },
  { secs: 15, label: '15s' },
  { secs: 30, label: '30s' },
  { secs: 60, label: '1m' },
  { secs: 300, label: '5m' },
];

const SAMPLE_CAP_PRESETS = [
  { count: 1000, label: '1k' },
  { count: 2000, label: '2k' },
  { count: 4000, label: '4k' },
];

const METRIC_META: { key: RtMetricKey; label: string; color: string; dash?: string }[] = [
  { key: 'p95Ms', label: 'P95', color: '#F59E0B' },
  { key: 'p50Ms', label: 'P50', color: '#06B6D4' },
  { key: 'avgMs', label: 'Avg', color: '#10B981', dash: '4 3' },
  { key: 'p90Ms', label: 'P90', color: '#A855F7' },
  { key: 'p99Ms', label: 'P99', color: '#EC4899' },
  { key: 'maxMs', label: 'Max', color: '#EF4444', dash: '2 2' },
];

const BASELINE_COLORS = ['#A855F7', '#EC4899', '#14B8A6', '#94A3B8'];

function fmtBucketLabel(secs: number): string {
  if (secs >= 60 && secs % 60 === 0) return `${secs / 60}m`;
  return `${secs}s`;
}

function fmtElapsedSec(secs: number): string {
  const s = Math.max(0, Math.floor(Number(secs) || 0));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (hh > 0) return `+${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  return `+${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

function fmtMsAxis(v: number): string {
  if (!Number.isFinite(v)) return '0';
  if (v >= 10000) return `${(v / 1000).toFixed(0)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(Math.round(v));
}

function computeNiceMax(maxVal: number): number {
  const raw = Math.max(maxVal * 1.12, 10);
  const mag = Math.pow(10, Math.floor(Math.log10(raw / 4 || 1)));
  const norm = raw / 4 / mag;
  const niceStep = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  return Math.ceil(raw / niceStep) * niceStep;
}

function shortRunCode(r: PerformanceTestRun): string {
  const m = r.name.match(/#([^\s]+)$/);
  return m ? `#${m[1]}` : `#${r.id.replace(/^vault-[a-z0-9_]+-/i, '')}`;
}

const VerticalXAxisTick: React.FC<{
  x?: number;
  y?: number;
  payload?: { value?: string | number };
  tickFill: string;
  formatVal?: (v: string | number) => string;
}> = ({ x = 0, y = 0, payload, tickFill, formatVal }) => {
  const rawVal = payload?.value ?? '';
  const full = formatVal ? formatVal(rawVal) : String(rawVal);
  const display = full.length > 16 ? `${full.slice(0, 14)}…` : full;
  return (
    <g transform={`translate(${Number(x)},${Number(y)})`}>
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
};

// Lightweight custom SVG dot for fast rendering of up to 4,000 raw scatter samples
const RawDotShape = (props: { cx?: number; cy?: number; fill?: string; payload?: RtRawScatterPoint }) => {
  const { cx, cy, fill, payload } = props;
  if (cx === undefined || cy === undefined || Number.isNaN(cx) || Number.isNaN(cy)) return null;
  const isFail = payload && !payload.ok;
  return (
    <circle
      cx={cx}
      cy={cy}
      r={isFail ? 3.2 : 2.3}
      fill={fill || '#06B6D4'}
      fillOpacity={isFail ? 0.85 : 0.52}
      stroke={isFail ? '#FCA5A5' : 'none'}
      strokeWidth={isFail ? 0.7 : 0}
    />
  );
};

// =========================================================================
// Single Side-by-Side Panel (Aggregated or Raw Scatter)
// =========================================================================
const SingleRtPanel: React.FC<{
  testIdLabel: string;
  isCurrent: boolean;
  deltaP95Pct?: number | null;
  subtitle: string;
  color: string;
  granularity: RtGranularityMode;
  points: RtOverTimeBucketPoint[];
  rawPoints: RtRawScatterPoint[];
  bucketSecs: number;
  xMode: ThroughputXMode;
  metrics: RtMetricKey[];
  aggStyle: 'line' | 'area';
  slaP95Ms: number;
  rtSlaEnabled: boolean;
  yMax: number;
  xMaxSecs: number;
  showYAxis: boolean;
  theme: 'dark' | 'light';
  legendSeries: LegendSeriesItem[];
  hiddenKeys: Set<string>;
}> = ({
  testIdLabel,
  isCurrent,
  deltaP95Pct,
  subtitle,
  color,
  granularity,
  points,
  rawPoints,
  bucketSecs,
  xMode,
  metrics,
  aggStyle,
  slaP95Ms,
  rtSlaEnabled,
  yMax,
  xMaxSecs,
  showYAxis,
  theme,
  legendSeries,
  hiddenKeys,
}) => {
  const isLight = theme === 'light';
  const gridStroke = isLight ? '#E2E8F0' : '#1F2937';
  const tickFill = isLight ? '#475569' : '#9CA3AF';
  const isBreakdown = legendSeries.length > 0;
  const visibleSeries = useMemo(
    () => legendSeries.filter((s) => !hiddenKeys.has(s.key)),
    [legendSeries, hiddenKeys]
  );

  const improved = deltaP95Pct !== null && deltaP95Pct !== undefined && deltaP95Pct < -0.5;
  const regressed = deltaP95Pct !== null && deltaP95Pct !== undefined && deltaP95Pct > 0.5;

  // Aggregated data
  const aggData = useMemo(() => {
    if (granularity !== 'aggregated') return [];
    return points.map((pt) => {
      const row: Record<string, unknown> = { ...pt, __pt: pt };
      if (isBreakdown) {
        for (const s of legendSeries) {
          row[s.key] = hiddenKeys.has(s.key) ? null : pt.breakdownP95?.[s.key] ?? null;
        }
      }
      return row;
    });
  }, [granularity, points, isBreakdown, legendSeries, hiddenKeys]);

  // Raw scatter grouped by seriesKey
  const rawSeriesGroups = useMemo(() => {
    if (granularity !== 'raw') return [];
    if (!isBreakdown) {
      return [{ key: 'all', label: testIdLabel, color, data: rawPoints }];
    }
    const byKey = new Map<string, RtRawScatterPoint[]>();
    for (const pt of rawPoints) {
      if (!byKey.has(pt.seriesKey)) byKey.set(pt.seriesKey, []);
      byKey.get(pt.seriesKey)!.push(pt);
    }
    return visibleSeries.map((s) => ({
      key: s.key,
      label: s.label,
      color: s.color,
      data: byKey.get(s.key) || [],
    }));
  }, [granularity, isBreakdown, rawPoints, visibleSeries, testIdLabel, color]);

  const xAxisTitle =
    granularity === 'raw'
      ? 'Elapsed (Raw Tx)'
      : xMode === 'clock'
      ? `Clock Time (${fmtBucketLabel(bucketSecs)})`
      : `Elapsed (${fmtBucketLabel(bucketSecs)})`;

  const xInterval =
    points.length > 24 ? Math.max(1, Math.floor(points.length / 12)) : 'preserveStartEnd';
  const chartMargin = { top: 14, right: 14, left: showYAxis ? 4 : 16, bottom: 8 };

  return (
    <div
      data-panel-title={`${testIdLabel}${isCurrent ? ' (Current)' : ''}`}
      className={`flex flex-col py-2.5 ${
        showYAxis ? 'min-w-[300px] flex-[1.15] pl-2 pr-1.5' : 'min-w-[250px] flex-1 px-1.5'
      }`}
    >
      <div className={`mb-1.5 space-y-0.5 ${showYAxis ? 'pl-[54px]' : 'pl-4'}`}>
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
            >
              Cur {deltaP95Pct > 0 ? '+' : ''}
              {deltaP95Pct.toFixed(1)}%
            </span>
          )}
        </div>
        <div className="metric-num truncate text-[10px] text-[#9CA3AF]">{subtitle}</div>
      </div>

      <div className="h-[290px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          {granularity === 'raw' ? (
            <ScatterChart margin={chartMargin}>
              <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
              <XAxis
                type="number"
                dataKey="xSecs"
                domain={[0, Math.max(1, xMaxSecs)]}
                height={68}
                axisLine={{ stroke: gridStroke }}
                tickLine={false}
                tick={(props: { x?: number; y?: number; payload?: { value?: string | number } }) => (
                  <VerticalXAxisTick
                    {...props}
                    tickFill={tickFill}
                    formatVal={(v) => fmtElapsedSec(Number(v))}
                  />
                )}
                label={{
                  value: xAxisTitle,
                  position: 'insideBottom',
                  offset: -2,
                  fill: tickFill,
                  fontSize: 9.5,
                  fontWeight: 600,
                }}
              />
              <YAxis
                type="number"
                dataKey="rtMs"
                domain={[0, yMax]}
                allowDataOverflow={true}
                hide={!showYAxis}
                width={showYAxis ? 54 : 0}
                tick={{ fill: tickFill, fontSize: 9.5, fontFamily: 'JetBrains Mono, monospace' }}
                axisLine={showYAxis ? { stroke: gridStroke } : false}
                tickLine={false}
                tickFormatter={fmtMsAxis}
                label={
                  showYAxis
                    ? {
                        value: 'Response Time (ms)',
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
              <ZAxis range={[16, 16]} />
              <Tooltip
                cursor={{ strokeDasharray: '3 3', stroke: tickFill }}
                content={({ active, payload }) => {
                  if (!active || !payload || payload.length === 0) return null;
                  const pt = payload[0].payload as RtRawScatterPoint;
                  if (!pt) return null;
                  return (
                    <div
                      className="rounded-md border px-2.5 py-2 text-xs shadow-lg max-w-[260px]"
                      style={{
                        backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                        borderColor: isLight ? '#CBD5E1' : '#374151',
                        color: isLight ? '#0F172A' : '#F9FAFB',
                      }}
                    >
                      <div className="metric-num font-semibold" style={{ color }}>
                        {testIdLabel} · {pt.label}
                      </div>
                      <div className="mt-1 space-y-0.5 text-[11px]">
                        <div className="truncate font-medium">{pt.tx}</div>
                        <div className="flex justify-between gap-4">
                          <span className="opacity-75">Response Time:</span>
                          <strong className="metric-num">{Math.round(pt.rtMs).toLocaleString()} ms</strong>
                        </div>
                        <div className="flex justify-between gap-4">
                          <span className="opacity-75">Status:</span>
                          <strong className={pt.ok ? 'text-[#10B981]' : 'text-[#EF4444]'}>
                            {pt.ok ? 'Pass' : 'Fail'}
                          </strong>
                        </div>
                      </div>
                    </div>
                  );
                }}
              />
              {rtSlaEnabled && slaP95Ms > 0 && slaP95Ms <= yMax && (
                <ReferenceLine
                  y={slaP95Ms}
                  stroke="#EF4444"
                  strokeDasharray="5 3"
                  strokeWidth={1.2}
                />
              )}
              {rawSeriesGroups.map((g) => (
                <Scatter
                  key={g.key}
                  name={g.label}
                  data={g.data}
                  fill={g.color}
                  shape={<RawDotShape />}
                  isAnimationActive={false}
                />
              ))}
            </ScatterChart>
          ) : aggStyle === 'area' ? (
            <AreaChart data={aggData} margin={chartMargin}>
              <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
              <XAxis
                dataKey="label"
                interval={xInterval}
                height={68}
                axisLine={{ stroke: gridStroke }}
                tickLine={false}
                tick={(props: { x?: number; y?: number; payload?: { value?: string | number } }) => (
                  <VerticalXAxisTick {...props} tickFill={tickFill} />
                )}
                label={{
                  value: xAxisTitle,
                  position: 'insideBottom',
                  offset: -2,
                  fill: tickFill,
                  fontSize: 9.5,
                  fontWeight: 600,
                }}
              />
              <YAxis
                domain={[0, yMax]}
                allowDataOverflow={true}
                hide={!showYAxis}
                width={showYAxis ? 54 : 0}
                tick={{ fill: tickFill, fontSize: 9.5, fontFamily: 'JetBrains Mono, monospace' }}
                axisLine={showYAxis ? { stroke: gridStroke } : false}
                tickLine={false}
                tickFormatter={fmtMsAxis}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                  borderColor: isLight ? '#CBD5E1' : '#374151',
                  borderRadius: 8,
                  fontSize: 11,
                }}
                formatter={(val: number, name: string) => [`${Math.round(Number(val)).toLocaleString()} ms`, name]}
              />
              {rtSlaEnabled && slaP95Ms > 0 && slaP95Ms <= yMax && (
                <ReferenceLine y={slaP95Ms} stroke="#EF4444" strokeDasharray="5 3" strokeWidth={1.2} />
              )}
              {isBreakdown
                ? visibleSeries.map((s) => (
                    <Area
                      key={s.key}
                      type="monotone"
                      dataKey={s.key}
                      name={`${s.label} (P95)`}
                      stroke={s.color}
                      fill={s.color}
                      fillOpacity={0.14}
                      strokeWidth={1.8}
                      connectNulls
                      isAnimationActive={false}
                    />
                  ))
                : METRIC_META.filter((m) => metrics.includes(m.key)).map((m) => (
                    <Area
                      key={m.key}
                      type="monotone"
                      dataKey={m.key}
                      name={m.label}
                      stroke={metrics.length === 1 ? color : m.color}
                      fill={metrics.length === 1 ? color : m.color}
                      fillOpacity={0.14}
                      strokeWidth={1.9}
                      strokeDasharray={m.dash}
                      connectNulls
                      isAnimationActive={false}
                    />
                  ))}
            </AreaChart>
          ) : (
            <LineChart data={aggData} margin={chartMargin}>
              <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
              <XAxis
                dataKey="label"
                interval={xInterval}
                height={68}
                axisLine={{ stroke: gridStroke }}
                tickLine={false}
                tick={(props: { x?: number; y?: number; payload?: { value?: string | number } }) => (
                  <VerticalXAxisTick {...props} tickFill={tickFill} />
                )}
                label={{
                  value: xAxisTitle,
                  position: 'insideBottom',
                  offset: -2,
                  fill: tickFill,
                  fontSize: 9.5,
                  fontWeight: 600,
                }}
              />
              <YAxis
                domain={[0, yMax]}
                allowDataOverflow={true}
                hide={!showYAxis}
                width={showYAxis ? 54 : 0}
                tick={{ fill: tickFill, fontSize: 9.5, fontFamily: 'JetBrains Mono, monospace' }}
                axisLine={showYAxis ? { stroke: gridStroke } : false}
                tickLine={false}
                tickFormatter={fmtMsAxis}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                  borderColor: isLight ? '#CBD5E1' : '#374151',
                  borderRadius: 8,
                  fontSize: 11,
                }}
                formatter={(val: number, name: string) => [`${Math.round(Number(val)).toLocaleString()} ms`, name]}
              />
              {rtSlaEnabled && slaP95Ms > 0 && slaP95Ms <= yMax && (
                <ReferenceLine y={slaP95Ms} stroke="#EF4444" strokeDasharray="5 3" strokeWidth={1.2} />
              )}
              {isBreakdown
                ? visibleSeries.map((s) => (
                    <Line
                      key={s.key}
                      type="monotone"
                      dataKey={s.key}
                      name={`${s.label} (P95)`}
                      stroke={s.color}
                      strokeWidth={1.9}
                      dot={false}
                      connectNulls
                      isAnimationActive={false}
                    />
                  ))
                : METRIC_META.filter((m) => metrics.includes(m.key)).map((m) => (
                    <Line
                      key={m.key}
                      type="monotone"
                      dataKey={m.key}
                      name={m.label}
                      stroke={metrics.length === 1 ? color : m.color}
                      strokeWidth={1.9}
                      strokeDasharray={m.dash}
                      dot={false}
                      connectNulls
                      isAnimationActive={false}
                    />
                  ))}
            </LineChart>
          )}
        </ResponsiveContainer>
      </div>
    </div>
  );
};

// =========================================================================
// Reusable App Response Time Over Time Card (Live + Custom Charts + Offline HTML)
// =========================================================================
export const AppRtOverTimeCard: React.FC<{
  appData: AppRtOverTimeData;
  currentLabel: string;
  granularity: RtGranularityMode;
  bucketSecs: number;
  xMode: ThroughputXMode;
  metrics: RtMetricKey[];
  aggStyle?: 'line' | 'area';
  compareMode: ThroughputCompareMode;
  yCapMode?: RtYCapMode;
  legendBy?: RtLegendByMode;
  slaP95Ms: number;
  rtSlaEnabled: boolean;
  theme: 'dark' | 'light';
  customTitle?: string;
  scopeBadge?: string;
  headerActions?: React.ReactNode;
  footerContent?: React.ReactNode;
}> = ({
  appData,
  currentLabel,
  granularity,
  bucketSecs,
  xMode,
  metrics,
  aggStyle = 'line',
  compareMode,
  yCapMode = 'none',
  legendBy = 'testId',
  slaP95Ms,
  rtSlaEnabled,
  theme,
  customTitle,
  scopeBadge,
  headerActions,
  footerContent,
}) => {
  const cardRef = useRef<HTMLDivElement>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'downloaded'>('idle');
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(new Set());

  const baselines: BaselineAppRtOverTimeData[] = appData.baselines || [];
  const hasBaselines = baselines.length > 0;
  const legendSeries: LegendSeriesItem[] = useMemo(
    () => (legendBy !== 'testId' ? appData.legendSeries || [] : []),
    [legendBy, appData.legendSeries]
  );
  const isBreakdown = legendSeries.length > 0;
  const visibleLegendSeries = useMemo(
    () => legendSeries.filter((s) => !hiddenKeys.has(s.key)),
    [legendSeries, hiddenKeys]
  );

  const activeMetrics: RtMetricKey[] = metrics.length > 0 ? metrics : ['p95Ms'];

  // Use side-by-side when baselines exist AND (user selected side-by-side, OR breakdown active, OR multi-metric in agg, OR clock mode)
  const effectiveCompare: ThroughputCompareMode =
    hasBaselines &&
    (compareMode === 'side-by-side' ||
      isBreakdown ||
      xMode === 'clock' ||
      (granularity === 'aggregated' && activeMetrics.length > 1))
      ? 'side-by-side'
      : 'overlay';

  useEffect(() => {
    setHiddenKeys(new Set());
  }, [legendBy, compareMode, granularity, appData.appName]);

  const toggleKey = (key: string) => {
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

  // Compute shared Y max and X max across current + baselines
  const { sharedYMax, xMaxSecs } = useMemo(() => {
    let maxY = 0;
    let maxX = 0;
    if (granularity === 'raw') {
      const scanRaw = (pts: RtRawScatterPoint[]) => {
        for (const p of pts) {
          if (p.rtMs > maxY) maxY = p.rtMs;
          if (p.xSecs > maxX) maxX = p.xSecs;
        }
      };
      scanRaw(appData.rawPoints || []);
      for (const b of baselines) scanRaw(b.rawPoints || []);
      if (yCapMode === 'p995') {
        const capCandidate = Math.max(
          appData.p995Ms || appData.p99Ms || maxY,
          ...baselines.map((b) => b.p995Ms || b.p99Ms || 0)
        );
        if (capCandidate > 0 && capCandidate < maxY) maxY = capCandidate;
      }
    } else {
      const scanAgg = (pts: RtOverTimeBucketPoint[]) => {
        for (const p of pts) {
          if (isBreakdown) {
            for (const s of visibleLegendSeries) {
              const v = p.breakdownP95?.[s.key] ?? 0;
              if (v > maxY) maxY = v;
            }
          } else {
            for (const mk of activeMetrics) {
              const v = Number(p[mk] ?? 0);
              if (v > maxY) maxY = v;
            }
          }
        }
      };
      scanAgg(appData.points || []);
      for (const b of baselines) scanAgg(b.points || []);
      if (yCapMode === 'p995') {
        const capCandidate = Math.max(
          appData.p995Ms || appData.p99Ms || maxY,
          ...baselines.map((b) => b.p995Ms || b.p99Ms || 0)
        );
        if (capCandidate > 0 && capCandidate < maxY) maxY = capCandidate;
      }
    }
    return { sharedYMax: computeNiceMax(maxY), xMaxSecs: Math.max(1, maxX) };
  }, [granularity, appData, baselines, isBreakdown, visibleLegendSeries, activeMetrics, yCapMode]);

  // Overlay merged aggregated rows (for single-run OR single-metric multi-run overlay)
  const overlayAggData = useMemo(() => {
    if (granularity !== 'aggregated' || effectiveCompare === 'side-by-side') return [];
    const primaryMetric = activeMetrics[0];
    return (appData.points || []).map((curPt, idx) => {
      const row: Record<string, unknown> = {
        ...curPt,
        __pt: curPt,
        current: hiddenKeys.has('current') ? null : curPt[primaryMetric],
      };
      if (isBreakdown && !hasBaselines) {
        for (const s of legendSeries) {
          row[s.key] = hiddenKeys.has(s.key) ? null : curPt.breakdownP95?.[s.key] ?? null;
        }
      }
      baselines.forEach((b, bIdx) => {
        const bPt = b.points[idx];
        const k = `base_${bIdx}`;
        row[k] = hiddenKeys.has(k) ? null : bPt ? bPt[primaryMetric] : null;
      });
      return row;
    });
  }, [
    granularity,
    effectiveCompare,
    appData.points,
    baselines,
    activeMetrics,
    hiddenKeys,
    isBreakdown,
    hasBaselines,
    legendSeries,
  ]);

  // Overlay raw scatter groups
  const overlayRawGroups = useMemo(() => {
    if (granularity !== 'raw' || effectiveCompare === 'side-by-side') return [];
    if (isBreakdown && !hasBaselines) {
      const byKey = new Map<string, RtRawScatterPoint[]>();
      for (const pt of appData.rawPoints || []) {
        if (!byKey.has(pt.seriesKey)) byKey.set(pt.seriesKey, []);
        byKey.get(pt.seriesKey)!.push(pt);
      }
      return visibleLegendSeries.map((s) => ({
        key: s.key,
        label: s.label,
        color: s.color,
        data: byKey.get(s.key) || [],
      }));
    }
    const groups: { key: string; label: string; color: string; data: RtRawScatterPoint[] }[] = [];
    if (!hiddenKeys.has('current')) {
      groups.push({
        key: 'current',
        label: `${currentLabel} (Current)`,
        color: '#06B6D4',
        data: appData.rawPoints || [],
      });
    }
    baselines.forEach((b, bIdx) => {
      const k = `base_${bIdx}`;
      if (!hiddenKeys.has(k)) {
        groups.push({
          key: k,
          label: b.label,
          color: BASELINE_COLORS[bIdx % BASELINE_COLORS.length],
          data: b.rawPoints || [],
        });
      }
    });
    return groups;
  }, [
    granularity,
    effectiveCompare,
    isBreakdown,
    hasBaselines,
    appData.rawPoints,
    visibleLegendSeries,
    hiddenKeys,
    currentLabel,
    baselines,
  ]);

  const clickableLegendItems: LegendSeriesItem[] = useMemo(() => {
    if (isBreakdown) return legendSeries;
    if (effectiveCompare === 'overlay' && hasBaselines) {
      return [
        { key: 'current', label: `${currentLabel} (Current)`, color: '#06B6D4' },
        ...baselines.map((b, bIdx) => ({
          key: `base_${bIdx}`,
          label: b.label,
          color: BASELINE_COLORS[bIdx % BASELINE_COLORS.length],
        })),
      ];
    }
    if (granularity === 'aggregated' && activeMetrics.length > 1) {
      return METRIC_META.filter((m) => activeMetrics.includes(m.key)).map((m) => ({
        key: m.key,
        label: m.label,
        color: m.color,
      }));
    }
    return [];
  }, [isBreakdown, legendSeries, effectiveCompare, hasBaselines, currentLabel, baselines, granularity, activeMetrics]);

  const handleCopyPng = async () => {
    const res = await copyChartContainerAsPng(
      cardRef.current,
      `${appData.appName} — Response Time Over Time`,
      theme
    );
    if (res === 'copied' || res === 'downloaded') {
      setCopyState(res);
      window.setTimeout(() => setCopyState('idle'), 1800);
    }
  };

  const xAxisTitle =
    granularity === 'raw'
      ? 'Elapsed (Raw Tx)'
      : xMode === 'clock'
      ? `Clock Time (${fmtBucketLabel(bucketSecs)})`
      : `Elapsed (${fmtBucketLabel(bucketSecs)})`;

  const xInterval =
    (appData.points?.length || 0) > 36
      ? Math.max(1, Math.floor(appData.points.length / 18))
      : 'preserveStartEnd';

  const primaryMetricMeta = METRIC_META.find((m) => m.key === activeMetrics[0]) || METRIC_META[0];

  return (
    <div
      ref={cardRef}
      className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden"
    >
      {/* Card Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          {granularity === 'raw' ? (
            <ScatterChartIcon className="h-4 w-4 text-[#06B6D4]" />
          ) : (
            <TrendingUp className="h-4 w-4 text-[#06B6D4]" />
          )}
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
            {customTitle ||
              `${appData.appName} — Response Time Over Time (${
                granularity === 'raw' ? 'Raw Scatter' : `${fmtBucketLabel(bucketSecs)} Aggregated`
              })`}
          </h3>
          {scopeBadge && (
            <span className="rounded border border-[#06B6D4]/30 bg-[#06B6D4]/10 px-2 py-0.5 text-[10px] font-medium text-[#22D3EE]">
              {scopeBadge}
            </span>
          )}
          {granularity === 'raw' ? (
            <span
              className={`metric-num rounded border px-2 py-0.5 text-[10px] ${
                appData.sampled
                  ? 'border-[#F59E0B]/30 bg-[#F59E0B]/10 text-[#F59E0B]'
                  : 'border-[#10B981]/30 bg-[#10B981]/10 text-[#34D399]'
              }`}
            >
              {appData.sampled
                ? `Showing ${(appData.rawPoints?.length || 0).toLocaleString()} of ${appData.totalSamples.toLocaleString()} raw tx (100% outliers kept)`
                : `100% raw (${(appData.rawPoints?.length || 0).toLocaleString()} tx)`}
            </span>
          ) : (
            <span className="metric-num rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10px] text-[#9CA3AF]">
              {appData.totalSamples.toLocaleString()} tx · {fmtBucketLabel(bucketSecs)} buckets
            </span>
          )}
          {baselines.map((b, bIdx) => {
            const pct = b.p95Ms > 0 ? ((appData.p95Ms - b.p95Ms) / b.p95Ms) * 100 : null;
            const improved = pct !== null && pct < -0.5;
            const regressed = pct !== null && pct > 0.5;
            return (
              <span
                key={b.runId}
                className="metric-num inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10px]"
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

      {/* KPI Summary Strip */}
      <div className="grid grid-cols-4 gap-2 border-b border-[#1F2937]/70 bg-[#0B0F19]/40 px-4 py-2 text-[11px] sm:grid-cols-7">
        {[
          { label: 'Total Tx', value: appData.totalSamples.toLocaleString(), tone: 'text-[#F9FAFB]' },
          { label: 'Avg', value: `${Math.round(appData.avgMs).toLocaleString()} ms`, tone: 'text-[#10B981]' },
          { label: 'P50', value: `${Math.round(appData.p50Ms).toLocaleString()} ms`, tone: 'text-[#22D3EE]' },
          { label: 'P90', value: `${Math.round(appData.p90Ms).toLocaleString()} ms`, tone: 'text-[#06B6D4]' },
          { label: 'P95', value: `${Math.round(appData.p95Ms).toLocaleString()} ms`, tone: 'text-[#F59E0B]' },
          { label: 'P99', value: `${Math.round(appData.p99Ms).toLocaleString()} ms`, tone: 'text-[#EC4899]' },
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

      {/* Clickable Legend Strip */}
      {clickableLegendItems.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[#1F2937]/70 bg-[#0B0F19]/25 px-4 py-2 text-[10.5px]">
          <span className="mr-1 text-[9.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
            Legend:
          </span>
          {clickableLegendItems.map((s) => {
            const off = hiddenKeys.has(s.key);
            return (
              <button
                key={s.key}
                type="button"
                onClick={() => toggleKey(s.key)}
                className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 transition-opacity ${
                  off
                    ? 'border-[#1F2937] bg-transparent text-[#6B7280] line-through opacity-50'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#D1D5DB] hover:border-[#374151]'
                }`}
              >
                <span className="h-2 w-2 shrink-0 rounded-sm" style={{ backgroundColor: s.color }} />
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

      {/* Chart Body */}
      <div className={effectiveCompare === 'side-by-side' ? 'px-2 pb-3 pt-1' : 'p-4'}>
        {effectiveCompare === 'side-by-side' ? (
          <div className="flex flex-nowrap overflow-x-auto divide-x divide-[#1F2937] rounded-md border border-[#1F2937]/80 bg-[#0B0F19]/35">
            <SingleRtPanel
              testIdLabel={currentLabel}
              isCurrent={true}
              subtitle={`${appData.totalSamples.toLocaleString()} tx · P50 ${Math.round(appData.p50Ms)}ms · P95 ${Math.round(appData.p95Ms)}ms`}
              color="#06B6D4"
              granularity={granularity}
              points={appData.points || []}
              rawPoints={appData.rawPoints || []}
              bucketSecs={bucketSecs}
              xMode={xMode}
              metrics={activeMetrics}
              aggStyle={aggStyle}
              slaP95Ms={slaP95Ms}
              rtSlaEnabled={rtSlaEnabled}
              yMax={sharedYMax}
              xMaxSecs={xMaxSecs}
              showYAxis={true}
              theme={theme}
              legendSeries={legendSeries}
              hiddenKeys={hiddenKeys}
            />
            {baselines.map((b, bIdx) => {
              const deltaP95Pct =
                b.p95Ms > 0 ? ((appData.p95Ms - b.p95Ms) / b.p95Ms) * 100 : null;
              return (
                <SingleRtPanel
                  key={b.runId}
                  testIdLabel={b.label}
                  isCurrent={false}
                  deltaP95Pct={deltaP95Pct}
                  subtitle={`${b.totalSamples.toLocaleString()} tx · P50 ${Math.round(b.p50Ms)}ms · P95 ${Math.round(b.p95Ms)}ms`}
                  color={BASELINE_COLORS[bIdx % BASELINE_COLORS.length]}
                  granularity={granularity}
                  points={b.points || []}
                  rawPoints={b.rawPoints || []}
                  bucketSecs={bucketSecs}
                  xMode={xMode}
                  metrics={activeMetrics}
                  aggStyle={aggStyle}
                  slaP95Ms={slaP95Ms}
                  rtSlaEnabled={rtSlaEnabled}
                  yMax={sharedYMax}
                  xMaxSecs={xMaxSecs}
                  showYAxis={false}
                  theme={theme}
                  legendSeries={legendSeries}
                  hiddenKeys={hiddenKeys}
                />
              );
            })}
          </div>
        ) : granularity === 'raw' ? (
          <div className="h-[360px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <ScatterChart margin={{ top: 14, right: 20, left: 6, bottom: 8 }}>
                <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                <XAxis
                  type="number"
                  dataKey="xSecs"
                  domain={[0, xMaxSecs]}
                  height={72}
                  axisLine={{ stroke: gridStroke }}
                  tickLine={false}
                  tick={(props: { x?: number; y?: number; payload?: { value?: string | number } }) => (
                    <VerticalXAxisTick
                      {...props}
                      tickFill={tickFill}
                      formatVal={(v) => fmtElapsedSec(Number(v))}
                    />
                  )}
                  label={{
                    value: xAxisTitle,
                    position: 'insideBottom',
                    offset: -2,
                    fill: tickFill,
                    fontSize: 10,
                    fontWeight: 600,
                  }}
                />
                <YAxis
                  type="number"
                  dataKey="rtMs"
                  domain={[0, sharedYMax]}
                  allowDataOverflow={true}
                  width={56}
                  tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                  axisLine={{ stroke: gridStroke }}
                  tickLine={false}
                  tickFormatter={fmtMsAxis}
                  label={{
                    value: 'Response Time (ms)',
                    angle: -90,
                    position: 'insideLeft',
                    offset: 8,
                    fill: tickFill,
                    fontSize: 10.5,
                    style: { textAnchor: 'middle' },
                  }}
                />
                <ZAxis range={[16, 16]} />
                <Tooltip
                  cursor={{ strokeDasharray: '3 3', stroke: tickFill }}
                  content={({ active, payload }) => {
                    if (!active || !payload || payload.length === 0) return null;
                    const pt = payload[0].payload as RtRawScatterPoint;
                    if (!pt) return null;
                    return (
                      <div
                        className="rounded-md border px-3 py-2 text-xs shadow-lg max-w-[280px]"
                        style={{
                          backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                          borderColor: isLight ? '#CBD5E1' : '#374151',
                          color: isLight ? '#0F172A' : '#F9FAFB',
                        }}
                      >
                        <div className="metric-num font-semibold text-[#06B6D4]">{pt.label}</div>
                        <div className="mt-1 space-y-0.5 text-[11px]">
                          <div className="truncate font-medium">{pt.tx}</div>
                          <div className="flex justify-between gap-4">
                            <span className="opacity-75">Response Time:</span>
                            <strong className="metric-num">
                              {Math.round(pt.rtMs).toLocaleString()} ms
                            </strong>
                          </div>
                          <div className="flex justify-between gap-4">
                            <span className="opacity-75">Status:</span>
                            <strong className={pt.ok ? 'text-[#10B981]' : 'text-[#EF4444]'}>
                              {pt.ok ? 'Pass' : 'Fail'}
                            </strong>
                          </div>
                        </div>
                      </div>
                    );
                  }}
                />
                {rtSlaEnabled && slaP95Ms > 0 && slaP95Ms <= sharedYMax && (
                  <ReferenceLine
                    y={slaP95Ms}
                    stroke="#EF4444"
                    strokeDasharray="5 3"
                    strokeWidth={1.4}
                    label={{
                      value: `SLA (${slaP95Ms.toLocaleString()}ms)`,
                      position: 'insideTopRight',
                      fill: '#EF4444',
                      fontSize: 10,
                    }}
                  />
                )}
                {overlayRawGroups.map((g) => (
                  <Scatter
                    key={g.key}
                    name={g.label}
                    data={g.data}
                    fill={g.color}
                    shape={<RawDotShape />}
                    isAnimationActive={false}
                  />
                ))}
              </ScatterChart>
            </ResponsiveContainer>
          </div>
        ) : (
          <div className="h-[340px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              {aggStyle === 'area' ? (
                <AreaChart data={overlayAggData} margin={{ top: 14, right: 20, left: 6, bottom: 8 }}>
                  <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                  <XAxis
                    dataKey="label"
                    interval={xInterval}
                    height={72}
                    axisLine={{ stroke: gridStroke }}
                    tickLine={false}
                    tick={(props: { x?: number; y?: number; payload?: { value?: string | number } }) => (
                      <VerticalXAxisTick {...props} tickFill={tickFill} />
                    )}
                    label={{
                      value: xAxisTitle,
                      position: 'insideBottom',
                      offset: -2,
                      fill: tickFill,
                      fontSize: 10,
                      fontWeight: 600,
                    }}
                  />
                  <YAxis
                    domain={[0, sharedYMax]}
                    allowDataOverflow={true}
                    width={56}
                    tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                    axisLine={{ stroke: gridStroke }}
                    tickLine={false}
                    tickFormatter={fmtMsAxis}
                    label={{
                      value: 'Response Time (ms)',
                      angle: -90,
                      position: 'insideLeft',
                      offset: 8,
                      fill: tickFill,
                      fontSize: 10.5,
                      style: { textAnchor: 'middle' },
                    }}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                      borderColor: isLight ? '#CBD5E1' : '#374151',
                      borderRadius: 8,
                      fontSize: 11,
                    }}
                    formatter={(val: number, name: string) => [
                      `${Math.round(Number(val)).toLocaleString()} ms`,
                      name,
                    ]}
                  />
                  {rtSlaEnabled && slaP95Ms > 0 && slaP95Ms <= sharedYMax && (
                    <ReferenceLine
                      y={slaP95Ms}
                      stroke="#EF4444"
                      strokeDasharray="5 3"
                      strokeWidth={1.4}
                      label={{
                        value: `SLA (${slaP95Ms.toLocaleString()}ms)`,
                        position: 'insideTopRight',
                        fill: '#EF4444',
                        fontSize: 10,
                      }}
                    />
                  )}
                  {isBreakdown ? (
                    visibleLegendSeries.map((s) => (
                      <Area
                        key={s.key}
                        type="monotone"
                        dataKey={s.key}
                        name={`${s.label} (P95)`}
                        stroke={s.color}
                        fill={s.color}
                        fillOpacity={0.14}
                        strokeWidth={1.9}
                        connectNulls
                        isAnimationActive={false}
                      />
                    ))
                  ) : hasBaselines ? (
                    <>
                      {!hiddenKeys.has('current') && (
                        <Area
                          type="monotone"
                          dataKey="current"
                          name={`Current (${currentLabel}) ${primaryMetricMeta.label}`}
                          stroke="#06B6D4"
                          fill="#06B6D4"
                          fillOpacity={0.16}
                          strokeWidth={2.2}
                          connectNulls
                          isAnimationActive={false}
                        />
                      )}
                      {baselines.map((b, bIdx) =>
                        hiddenKeys.has(`base_${bIdx}`) ? null : (
                          <Area
                            key={b.runId}
                            type="monotone"
                            dataKey={`base_${bIdx}`}
                            name={`${b.label} ${primaryMetricMeta.label}`}
                            stroke={BASELINE_COLORS[bIdx % BASELINE_COLORS.length]}
                            fill={BASELINE_COLORS[bIdx % BASELINE_COLORS.length]}
                            fillOpacity={0.1}
                            strokeWidth={1.8}
                            connectNulls
                            isAnimationActive={false}
                          />
                        )
                      )}
                    </>
                  ) : (
                    METRIC_META.filter(
                      (m) => activeMetrics.includes(m.key) && !hiddenKeys.has(m.key)
                    ).map((m) => (
                      <Area
                        key={m.key}
                        type="monotone"
                        dataKey={m.key}
                        name={m.label}
                        stroke={m.color}
                        fill={m.color}
                        fillOpacity={0.14}
                        strokeWidth={2}
                        strokeDasharray={m.dash}
                        connectNulls
                        isAnimationActive={false}
                      />
                    ))
                  )}
                </AreaChart>
              ) : (
                <LineChart data={overlayAggData} margin={{ top: 14, right: 20, left: 6, bottom: 8 }}>
                  <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                  <XAxis
                    dataKey="label"
                    interval={xInterval}
                    height={72}
                    axisLine={{ stroke: gridStroke }}
                    tickLine={false}
                    tick={(props: { x?: number; y?: number; payload?: { value?: string | number } }) => (
                      <VerticalXAxisTick {...props} tickFill={tickFill} />
                    )}
                    label={{
                      value: xAxisTitle,
                      position: 'insideBottom',
                      offset: -2,
                      fill: tickFill,
                      fontSize: 10,
                      fontWeight: 600,
                    }}
                  />
                  <YAxis
                    domain={[0, sharedYMax]}
                    allowDataOverflow={true}
                    width={56}
                    tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                    axisLine={{ stroke: gridStroke }}
                    tickLine={false}
                    tickFormatter={fmtMsAxis}
                    label={{
                      value: 'Response Time (ms)',
                      angle: -90,
                      position: 'insideLeft',
                      offset: 8,
                      fill: tickFill,
                      fontSize: 10.5,
                      style: { textAnchor: 'middle' },
                    }}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                      borderColor: isLight ? '#CBD5E1' : '#374151',
                      borderRadius: 8,
                      fontSize: 11,
                    }}
                    formatter={(val: number, name: string) => [
                      `${Math.round(Number(val)).toLocaleString()} ms`,
                      name,
                    ]}
                  />
                  {rtSlaEnabled && slaP95Ms > 0 && slaP95Ms <= sharedYMax && (
                    <ReferenceLine
                      y={slaP95Ms}
                      stroke="#EF4444"
                      strokeDasharray="5 3"
                      strokeWidth={1.4}
                      label={{
                        value: `SLA (${slaP95Ms.toLocaleString()}ms)`,
                        position: 'insideTopRight',
                        fill: '#EF4444',
                        fontSize: 10,
                      }}
                    />
                  )}
                  {isBreakdown ? (
                    visibleLegendSeries.map((s) => (
                      <Line
                        key={s.key}
                        type="monotone"
                        dataKey={s.key}
                        name={`${s.label} (P95)`}
                        stroke={s.color}
                        strokeWidth={1.9}
                        dot={false}
                        connectNulls
                        isAnimationActive={false}
                      />
                    ))
                  ) : hasBaselines ? (
                    <>
                      {!hiddenKeys.has('current') && (
                        <Line
                          type="monotone"
                          dataKey="current"
                          name={`Current (${currentLabel}) ${primaryMetricMeta.label}`}
                          stroke="#06B6D4"
                          strokeWidth={2.2}
                          dot={false}
                          connectNulls
                          isAnimationActive={false}
                        />
                      )}
                      {baselines.map((b, bIdx) =>
                        hiddenKeys.has(`base_${bIdx}`) ? null : (
                          <Line
                            key={b.runId}
                            type="monotone"
                            dataKey={`base_${bIdx}`}
                            name={`${b.label} ${primaryMetricMeta.label}`}
                            stroke={BASELINE_COLORS[bIdx % BASELINE_COLORS.length]}
                            strokeWidth={1.9}
                            dot={false}
                            connectNulls
                            isAnimationActive={false}
                          />
                        )
                      )}
                    </>
                  ) : (
                    METRIC_META.filter(
                      (m) => activeMetrics.includes(m.key) && !hiddenKeys.has(m.key)
                    ).map((m) => (
                      <Line
                        key={m.key}
                        type="monotone"
                        dataKey={m.key}
                        name={m.label}
                        stroke={m.color}
                        strokeWidth={2}
                        strokeDasharray={m.dash}
                        dot={false}
                        connectNulls
                        isAnimationActive={false}
                      />
                    ))
                  )}
                </LineChart>
              )}
            </ResponsiveContainer>
          </div>
        )}

        {/* Footer Meta */}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-[#9CA3AF]">
          <span>
            {granularity === 'raw'
              ? `Non-aggregated individual transactions${yCapMode === 'p995' ? ' · Y capped at P99.5' : ''}`
              : hasBaselines
              ? `${1 + baselines.length} Test IDs · ${
                  effectiveCompare === 'side-by-side' ? 'Side-by-Side (Shared Y-axis)' : 'Overlay'
                }`
              : `${(appData.points || []).length} intervals (${fmtBucketLabel(bucketSecs)} each)`}
          </span>
          <span className="metric-num">X: {xAxisTitle} · Y: Response Time (ms)</span>
        </div>
      </div>

      {footerContent}
    </div>
  );
};

// =========================================================================
// Live Diagnostic Tab Component
// =========================================================================
interface RtOverTimeDiagnosticTabProps {
  run: PerformanceTestRun;
  baselineRuns: PerformanceTestRun[];
  theme: 'dark' | 'light';
  localAppFilter: MultiFilterState;
  localScenarioFilter: MultiFilterState;
  localEndpointFilter: MultiFilterState;
  localScopeLabel: string;
  onChartSaved: (chart: SavedDiagnosticChart, showInReport: boolean) => void;
}

export const RtOverTimeDiagnosticTab: React.FC<RtOverTimeDiagnosticTabProps> = ({
  run,
  baselineRuns,
  theme,
  localAppFilter,
  localScenarioFilter,
  localEndpointFilter,
  localScopeLabel,
  onChartSaved,
}) => {
  const [granularity, setGranularity] = useState<RtGranularityMode>('aggregated');
  const [bucketSecs, setBucketSecs] = useState<number>(60);
  const [customBucketInput, setCustomBucketInput] = useState<string>('60');
  const [maxPoints, setMaxPoints] = useState<number>(2000);
  const [metrics, setMetrics] = useState<RtMetricKey[]>(['p95Ms', 'p50Ms']);
  const [aggStyle, setAggStyle] = useState<'line' | 'area'>('line');
  const [xMode, setXMode] = useState<ThroughputXMode>('elapsed');
  const [compareMode, setCompareMode] = useState<ThroughputCompareMode>('side-by-side');
  const [yCapMode, setYCapMode] = useState<RtYCapMode>('none');
  const [legendBy, setLegendBy] = useState<RtLegendByMode>('testId');
  const [selectedApp, setSelectedApp] = useState<string>('ALL');
  const [customTitle, setCustomTitle] = useState<string>('');
  const [savingChart, setSavingChart] = useState<boolean>(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [payload, setPayload] = useState<DiagnosticRtOverTimePayload | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedApp('ALL');
  }, [run.id]);

  const toggleMetric = (mk: RtMetricKey) => {
    setMetrics((prev) => {
      if (prev.includes(mk)) {
        return prev.length > 1 ? prev.filter((x) => x !== mk) : prev;
      }
      return [...prev, mk];
    });
  };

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
      setPayload(null);
      setError('Response Time Over Time requires a DuckDB Vault run.');
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    const loadData = async () => {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams();
        params.set('granularity', granularity);
        params.set('bucketSecs', String(bucketSecs));
        params.set('maxPoints', String(maxPoints));
        params.set('xMode', xMode);
        params.set('legendBy', legendBy);
        if (baselineIdsKey) params.set('baselineIds', baselineIdsKey);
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
          `/api/runs/${encodeURIComponent(run.id)}/rt-over-time?${params.toString()}`,
          { signal: controller.signal }
        );
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok || !data.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        setPayload({
          runId: data.runId,
          baselineRunIds: Array.isArray(data.baselineRunIds) ? data.baselineRunIds : [],
          granularity: data.granularity === 'raw' ? 'raw' : 'aggregated',
          bucketSecs: data.bucketSecs,
          maxPoints: data.maxPoints,
          xMode: data.xMode === 'clock' ? 'clock' : 'elapsed',
          legendBy: data.legendBy || legendBy,
          apps: Array.isArray(data.apps) ? data.apps : [],
        });
      } catch (err: unknown) {
        if (cancelled) return;
        if ((err as { name?: string })?.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Failed to load response time series.');
        setPayload(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    loadData();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [run.id, run.source, baselineIdsKey, granularity, bucketSecs, maxPoints, xMode, legendBy, filterSig]);

  const applyCustomBucket = () => {
    const parsed = Math.round(Number(customBucketInput));
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 3600) {
      setBucketSecs(parsed);
      setCustomBucketInput(String(parsed));
    } else {
      setCustomBucketInput(String(bucketSecs));
    }
  };

  const appNames = useMemo(() => (payload?.apps || []).map((a) => a.appName), [payload]);
  const visibleApps = useMemo(() => {
    if (!payload) return [];
    if (selectedApp === 'ALL') return payload.apps;
    return payload.apps.filter((a) => a.appName === selectedApp);
  }, [payload, selectedApp]);

  const anyBaselinesLoaded = useMemo(
    () =>
      baselineRuns.length > 0 ||
      (payload?.apps || []).some((a) => (a.baselines?.length ?? 0) > 0),
    [baselineRuns.length, payload]
  );

  const suggestedTitle = useMemo(() => {
    const scopePart =
      selectedApp !== 'ALL'
        ? selectedApp
        : visibleApps.length === 1
        ? visibleApps[0].appName
        : localScopeLabel;
    if (granularity === 'raw') {
      return `${scopePart} — Response Time Over Time (Raw Scatter)`;
    }
    const mLabels = METRIC_META.filter((m) => metrics.includes(m.key))
      .map((m) => m.label)
      .join(' & ');
    return `${scopePart} — Response Time Over Time (${mLabels}, ${fmtBucketLabel(bucketSecs)})`;
  }, [selectedApp, visibleApps, localScopeLabel, granularity, metrics, bucketSecs]);

  const handleSaveToCustomCharts = async () => {
    if (!payload || visibleApps.length === 0) return;
    setSavingChart(true);
    setSavedNotice(null);
    try {
      const filteredPayload: DiagnosticRtOverTimePayload = {
        ...payload,
        apps: visibleApps,
      };
      const titleToSave = customTitle.trim() || suggestedTitle;
      const res = await fetch('/api/diagnostic-charts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runId: run.id,
          chartType: 'rt-over-time',
          title: titleToSave,
          scopeLabel: localScopeLabel,
          config: {
            granularity: payload.granularity,
            bucketSecs: payload.bucketSecs,
            maxPoints: payload.maxPoints,
            metrics,
            chartStyle: aggStyle,
            xMode: payload.xMode,
            compareMode,
            yCapMode,
            legendBy: payload.legendBy || legendBy,
            baselineRunIds: payload.baselineRunIds || [],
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
      setError(err instanceof Error ? err.message : 'Failed to save chart.');
    } finally {
      setSavingChart(false);
    }
  };

  const rtSlaEnabled = run.sla.rtEnabled !== false;
  const currentLabel = shortRunCode(run);

  return (
    <div className="space-y-3">
      {/* Controls & Save Bar */}
      <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-3.5 space-y-3">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          {/* Granularity Toggle: Aggregated (Line) vs Raw Samples (Scatter) */}
          <div className="flex items-center gap-1.5">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Granularity:
            </span>
            <button
              type="button"
              onClick={() => {
                setGranularity('aggregated');
                if (legendBy === 'status') setLegendBy('testId');
              }}
              className={`inline-flex items-center gap-1 rounded border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                granularity === 'aggregated'
                  ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                  : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
              }`}
            >
              <LineChartIcon className="h-3 w-3" />
              Aggregated (Line)
            </button>
            <button
              type="button"
              onClick={() => setGranularity('raw')}
              className={`inline-flex items-center gap-1 rounded border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                granularity === 'raw'
                  ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                  : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
              }`}
            >
              <ScatterChartIcon className="h-3 w-3" />
              Raw Samples (Scatter)
            </button>
          </div>

          {granularity === 'aggregated' ? (
            <>
              {/* Interval Presets */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  Interval:
                </span>
                {BUCKET_PRESETS.map((p) => (
                  <button
                    key={p.secs}
                    type="button"
                    onClick={() => {
                      setBucketSecs(p.secs);
                      setCustomBucketInput(String(p.secs));
                    }}
                    className={`metric-num rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                      bucketSecs === p.secs
                        ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                        : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    applyCustomBucket();
                  }}
                  className="inline-flex items-center gap-1"
                >
                  <input
                    type="number"
                    min={1}
                    max={3600}
                    step={5}
                    value={customBucketInput}
                    onChange={(e) => setCustomBucketInput(e.target.value)}
                    onBlur={applyCustomBucket}
                    className="metric-num w-[60px] rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[11px] text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                    aria-label="Custom bucket interval in seconds"
                  />
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[11px] font-medium text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
                  >
                    <RefreshCw className="h-3 w-3" />s
                  </button>
                </form>
              </div>

              {/* Multi-Select Metrics */}
              {legendBy === 'testId' && (
                <div className="flex flex-wrap items-center gap-1">
                  <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                    Metrics:
                  </span>
                  {METRIC_META.map((m) => {
                    const active = metrics.includes(m.key);
                    return (
                      <button
                        key={m.key}
                        type="button"
                        onClick={() => toggleMetric(m.key)}
                        className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                          active
                            ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#F9FAFB]'
                            : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                        }`}
                      >
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: m.color, opacity: active ? 1 : 0.35 }}
                        />
                        {m.label}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Mark Style */}
              <div className="flex items-center gap-1.5">
                <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  Mark:
                </span>
                <button
                  type="button"
                  onClick={() => setAggStyle('line')}
                  className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium ${
                    aggStyle === 'line'
                      ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                      : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                  }`}
                >
                  <LineChartIcon className="h-3 w-3" />
                  Line
                </button>
                <button
                  type="button"
                  onClick={() => setAggStyle('area')}
                  className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium ${
                    aggStyle === 'area'
                      ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                      : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                  }`}
                >
                  <AreaChartIcon className="h-3 w-3" />
                  Area
                </button>
              </div>
            </>
          ) : (
            /* Raw Samples Controls: Point Cap */
            <div className="flex items-center gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                Max Raw Points:
              </span>
              {SAMPLE_CAP_PRESETS.map((p) => (
                <button
                  key={p.count}
                  type="button"
                  onClick={() => setMaxPoints(p.count)}
                  className={`metric-num rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                    maxPoints === p.count
                      ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                      : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                  }`}
                  title="Plots 100% of raw transactions when scope ≤ cap; otherwise preserves 100% of failures & P99+ outliers plus uniform time-stratified body"
                >
                  {p.label}
                </button>
              ))}
            </div>
          )}

          {/* Y-Axis Cap */}
          <div className="flex items-center gap-1.5">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Y-Axis Cap:
            </span>
            {(
              [
                { id: 'none', label: 'No Cap' },
                { id: 'p995', label: 'Auto (P99.5)' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setYCapMode(opt.id)}
                className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                  yCapMode === opt.id
                    ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* X-Axis Mode (Aggregated) */}
          {granularity === 'aggregated' && (
            <div className="flex items-center gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                X-Axis:
              </span>
              {(
                [
                  { id: 'elapsed', label: 'Elapsed (+MM:SS)' },
                  { id: 'clock', label: 'Clock Time' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setXMode(opt.id)}
                  className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                    xMode === opt.id
                      ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                      : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                  }`}
                >
                  {opt.id === 'clock' && <Clock className="h-3 w-3" />}
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          {/* Compare Mode */}
          {anyBaselinesLoaded && (
            <div className="flex items-center gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                Compare:
              </span>
              <button
                type="button"
                onClick={() => setCompareMode('overlay')}
                className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                  compareMode === 'overlay'
                    ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                }`}
              >
                <Layers className="h-3 w-3" />
                Overlay
              </button>
              <button
                type="button"
                onClick={() => setCompareMode('side-by-side')}
                className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                  compareMode === 'side-by-side'
                    ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                }`}
              >
                <Columns2 className="h-3 w-3" />
                Side-by-Side
              </button>
            </div>
          )}

          {/* Legend By */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Color By:
            </span>
            {(
              [
                { id: 'testId', label: 'Test ID' },
                ...(granularity === 'raw' ? [{ id: 'status', label: 'Pass / Fail' }] : []),
                { id: 'app', label: 'Application' },
                { id: 'scenario', label: 'Scenario' },
                { id: 'transaction', label: 'Transaction' },
              ] as { id: RtLegendByMode; label: string }[]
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

          {/* Application Selector */}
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
            aria-label="Custom response time over time chart title"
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
      </div>

      {/* Loading / Error / Empty / Cards */}
      {loading ? (
        <div className="flex items-center justify-center gap-2 rounded-lg border border-[#1F2937] bg-[#111827] py-16 text-xs text-[#9CA3AF]">
          <Loader2 className="h-4 w-4 animate-spin text-[#06B6D4]" />
          {granularity === 'raw'
            ? `Fetching outlier-preserving raw samples (up to ${maxPoints.toLocaleString()} pts) from DuckDB...`
            : `Computing ${fmtBucketLabel(bucketSecs)} response time series from DuckDB...`}
        </div>
      ) : error ? (
        <div className="flex items-center gap-2 rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 px-4 py-4 text-xs text-[#FCA5A5]">
          <AlertCircle className="h-4 w-4 shrink-0 text-[#EF4444]" />
          <span>{error}</span>
        </div>
      ) : visibleApps.length === 0 ? (
        <div className="rounded-lg border border-[#1F2937] bg-[#111827] px-4 py-12 text-center text-xs text-[#9CA3AF]">
          No transaction samples found in the selected local scope.
        </div>
      ) : (
        <div className="space-y-3">
          {visibleApps.map((appData) => (
            <AppRtOverTimeCard
              key={appData.appName}
              appData={appData}
              currentLabel={currentLabel}
              granularity={payload?.granularity ?? granularity}
              bucketSecs={payload?.bucketSecs ?? bucketSecs}
              xMode={payload?.xMode ?? xMode}
              metrics={metrics}
              aggStyle={aggStyle}
              compareMode={compareMode}
              yCapMode={yCapMode}
              legendBy={payload?.legendBy || legendBy}
              slaP95Ms={run.sla.p95Ms}
              rtSlaEnabled={rtSlaEnabled}
              theme={theme}
              scopeBadge={localScopeLabel !== 'All Applications' ? localScopeLabel : undefined}
            />
          ))}
        </div>
      )}
    </div>
  );
};
