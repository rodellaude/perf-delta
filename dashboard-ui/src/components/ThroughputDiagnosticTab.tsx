import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  AreaChart as AreaChartIcon,
  BarChart3,
  Camera,
  Check,
  Clock,
  Columns2,
  Layers,
  LineChart as LineChartIcon,
  Loader2,
  PlusCircle,
  RefreshCw,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { MultiFilterState } from './MultiSelectFilter';
import { PerformanceTestRun } from '../types/performance';
import { copyChartContainerAsPng } from '../utils/chartExport';
import {
  AppThroughputData,
  BaselineAppThroughputData,
  DiagnosticThroughputPayload,
  LegendByMode,
  LegendSeriesItem,
  SavedDiagnosticChart,
  ThroughputChartStyle,
  ThroughputCompareMode,
  ThroughputPoint,
  ThroughputUnitMode,
  ThroughputXMode,
} from '../utils/offlineData';

const BUCKET_PRESETS = [
  { secs: 10, label: '10s' },
  { secs: 15, label: '15s' },
  { secs: 30, label: '30s' },
  { secs: 60, label: '1m' },
  { secs: 300, label: '5m' },
];

const BASELINE_COLORS = ['#A855F7', '#EC4899', '#14B8A6', '#94A3B8'];

function fmtBucketLabel(secs: number): string {
  if (secs >= 60 && secs % 60 === 0) return `${secs / 60}m`;
  return `${secs}s`;
}

function fmtDuration(secs: number): string {
  const s = Math.max(0, Math.round(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${r}s`;
  return `${r}s`;
}

function unitDisplayLabel(unitMode: ThroughputUnitMode, bucketSecs: number): string {
  if (unitMode === 'tps') return 'TPS (tx/s)';
  if (unitMode === 'tpm') return 'TPM (tx/m)';
  return `Tx / ${fmtBucketLabel(bucketSecs)}`;
}

function convertCount(count: number, unitMode: ThroughputUnitMode, bucketSecs: number): number {
  if (unitMode === 'tps') return Number((count / bucketSecs).toFixed(2));
  if (unitMode === 'tpm') return Number(((count / bucketSecs) * 60).toFixed(1));
  return count;
}

function fmtMetricVal(val: number, unitMode: ThroughputUnitMode): string {
  if (!Number.isFinite(val)) return '0';
  if (unitMode === 'tps') return val >= 100 ? val.toFixed(1) : val.toFixed(2);
  if (unitMode === 'tpm') return val >= 100 ? Math.round(val).toLocaleString() : val.toFixed(1);
  return Math.round(val).toLocaleString();
}

function fmtAxisTick(v: number): string {
  if (!Number.isFinite(v)) return '0';
  if (v >= 1000000) return `${(v / 1000000).toFixed(1)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k`;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function computeNiceMax(maxVal: number): number {
  const raw = Math.max(maxVal * 1.12, 1);
  const mag = Math.pow(10, Math.floor(Math.log10(raw / 4 || 1)));
  const norm = raw / 4 / mag;
  const niceStep = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  return Number((Math.ceil(raw / niceStep) * niceStep).toFixed(2));
}

function shortRunCode(r: PerformanceTestRun): string {
  const m = r.name.match(/#([^\s]+)$/);
  return m ? `#${m[1]}` : `#${r.id.replace(/^vault-[a-z0-9_]+-/i, '')}`;
}

interface VerticalTickProps {
  x?: number;
  y?: number;
  payload?: { value?: string | number };
  tickFill: string;
}

const VerticalXAxisTick: React.FC<VerticalTickProps> = ({ x = 0, y = 0, payload, tickFill }) => {
  const full = String(payload?.value ?? '');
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

interface SingleThroughputPanelProps {
  testIdLabel: string;
  isCurrent: boolean;
  deltaTpsPct?: number | null;
  subtitle: string;
  color: string;
  points: ThroughputPoint[];
  bucketSecs: number;
  unitMode: ThroughputUnitMode;
  xMode: ThroughputXMode;
  chartStyle: ThroughputChartStyle;
  yMax: number;
  showYAxis: boolean;
  theme: 'dark' | 'light';
  legendSeries: LegendSeriesItem[];
  hiddenKeys: Set<string>;
}

const SingleThroughputPanel: React.FC<SingleThroughputPanelProps> = ({
  testIdLabel,
  isCurrent,
  deltaTpsPct,
  subtitle,
  color,
  points,
  bucketSecs,
  unitMode,
  xMode,
  chartStyle,
  yMax,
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

  const chartData = useMemo(() => {
    return points.map((pt) => {
      const row: Record<string, unknown> = {
        label: pt.label,
        __pt: pt,
        value: convertCount(pt.count, unitMode, bucketSecs),
      };
      if (isBreakdown) {
        for (const s of legendSeries) {
          const rawCount = hiddenKeys.has(s.key) ? 0 : pt.breakdown?.[s.key] ?? 0;
          row[s.key] = convertCount(rawCount, unitMode, bucketSecs);
        }
      }
      return row;
    });
  }, [points, unitMode, bucketSecs, isBreakdown, legendSeries, hiddenKeys]);

  const maxLabelLen = useMemo(
    () => points.reduce((m, p) => Math.max(m, String(p.label || '').length), 5),
    [points]
  );
  const xAxisHeight = Math.min(96, Math.max(54, Math.ceil(maxLabelLen * 5.8) + 22));
  const xInterval = points.length > 24 ? Math.max(1, Math.floor(points.length / 12)) : 'preserveStartEnd';
  const xAxisTitle =
    xMode === 'clock'
      ? `Clock Time (${fmtBucketLabel(bucketSecs)})`
      : `Elapsed (${fmtBucketLabel(bucketSecs)})`;

  const improved = deltaTpsPct !== null && deltaTpsPct !== undefined && deltaTpsPct > 0.5;
  const regressed = deltaTpsPct !== null && deltaTpsPct !== undefined && deltaTpsPct < -0.5;

  const commonX = (
    <XAxis
      dataKey="label"
      interval={xInterval}
      height={xAxisHeight}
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
  );

  const commonY = (
    <YAxis
      domain={[0, yMax]}
      hide={!showYAxis}
      width={showYAxis ? 54 : 0}
      tick={{ fill: tickFill, fontSize: 9.5, fontFamily: 'JetBrains Mono, monospace' }}
      axisLine={showYAxis ? { stroke: gridStroke } : false}
      tickLine={false}
      tickFormatter={fmtAxisTick}
      label={
        showYAxis
          ? {
              value: unitDisplayLabel(unitMode, bucketSecs),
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
  );

  const commonTooltip = (
    <Tooltip
      cursor={{ fill: isLight ? 'rgba(15,23,42,0.05)' : 'rgba(255,255,255,0.05)' }}
      content={({ active, payload }) => {
        if (!active || !payload || payload.length === 0) return null;
        const raw = payload[0].payload as Record<string, unknown>;
        const pt = raw.__pt as ThroughputPoint;
        if (!pt) return null;
        const breakdownItems = isBreakdown
          ? visibleSeries
              .map((s) => ({
                ...s,
                count: pt.breakdown?.[s.key] ?? 0,
                val: convertCount(pt.breakdown?.[s.key] ?? 0, unitMode, bucketSecs),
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
              {testIdLabel} · {pt.label}
            </div>
            <div className="mt-1 space-y-0.5 text-[11px]">
              <div className="flex justify-between gap-4">
                <span className="opacity-75">{unitDisplayLabel(unitMode, bucketSecs)}:</span>
                <strong className="metric-num">
                  {fmtMetricVal(convertCount(pt.count, unitMode, bucketSecs), unitMode)}
                </strong>
              </div>
              <div className="flex justify-between gap-4 opacity-80">
                <span>Tx / TPS / TPM:</span>
                <strong className="metric-num">
                  {pt.count.toLocaleString()} · {pt.tps} · {pt.tpm}
                </strong>
              </div>
              {pt.errorCount > 0 && (
                <div className="flex justify-between gap-4 text-[#EF4444]">
                  <span>Errors:</span>
                  <strong className="metric-num">{pt.errorCount.toLocaleString()}</strong>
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
                        {fmtMetricVal(it.val, unitMode)}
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
  );

  const chartMargin = { top: 12, right: 14, left: showYAxis ? 4 : 16, bottom: 8 };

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
          {!isCurrent && deltaTpsPct !== null && deltaTpsPct !== undefined && (
            <span
              className={`metric-num rounded px-1.5 py-0.5 text-[9.5px] font-semibold ${
                improved
                  ? 'bg-[#10B981]/15 text-[#10B981]'
                  : regressed
                  ? 'bg-[#EF4444]/15 text-[#EF4444]'
                  : 'bg-[#1F2937] text-[#9CA3AF]'
              }`}
              title="Current Avg TPS delta compared to this baseline"
            >
              Cur {deltaTpsPct > 0 ? '+' : ''}
              {deltaTpsPct.toFixed(1)}%
            </span>
          )}
        </div>
        <div className="metric-num truncate text-[10px] text-[#9CA3AF]">{subtitle}</div>
      </div>

      <div className="h-[290px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          {chartStyle === 'line' ? (
            <LineChart data={chartData} margin={chartMargin}>
              <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
              {commonX}
              {commonY}
              {commonTooltip}
              {isBreakdown ? (
                visibleSeries.map((s) => (
                  <Line
                    key={s.key}
                    type="monotone"
                    dataKey={s.key}
                    name={s.label}
                    stroke={s.color}
                    strokeWidth={2}
                    dot={points.length <= 20}
                    isAnimationActive={false}
                  />
                ))
              ) : (
                <Line
                  type="monotone"
                  dataKey="value"
                  name={testIdLabel}
                  stroke={color}
                  strokeWidth={2}
                  dot={points.length <= 20}
                  isAnimationActive={false}
                />
              )}
            </LineChart>
          ) : chartStyle === 'area' ? (
            <AreaChart data={chartData} margin={chartMargin}>
              <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
              {commonX}
              {commonY}
              {commonTooltip}
              {isBreakdown ? (
                visibleSeries.map((s) => (
                  <Area
                    key={s.key}
                    type="monotone"
                    stackId="tp"
                    dataKey={s.key}
                    name={s.label}
                    stroke={s.color}
                    fill={s.color}
                    fillOpacity={0.22}
                    strokeWidth={1.8}
                    isAnimationActive={false}
                  />
                ))
              ) : (
                <Area
                  type="monotone"
                  dataKey="value"
                  name={testIdLabel}
                  stroke={color}
                  fill={color}
                  fillOpacity={0.2}
                  strokeWidth={2}
                  isAnimationActive={false}
                />
              )}
            </AreaChart>
          ) : (
            <BarChart data={chartData} margin={chartMargin} barCategoryGap="10%">
              <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
              {commonX}
              {commonY}
              {commonTooltip}
              {isBreakdown ? (
                visibleSeries.map((s) => (
                  <Bar
                    key={s.key}
                    stackId="tp"
                    dataKey={s.key}
                    name={s.label}
                    fill={s.color}
                    isAnimationActive={false}
                  />
                ))
              ) : (
                <Bar
                  dataKey="value"
                  name={testIdLabel}
                  fill={color}
                  radius={[3, 3, 0, 0]}
                  isAnimationActive={false}
                />
              )}
            </BarChart>
          )}
        </ResponsiveContainer>
      </div>
    </div>
  );
};

export const AppThroughputCard: React.FC<{
  appData: AppThroughputData;
  currentLabel: string;
  bucketSecs: number;
  unitMode: ThroughputUnitMode;
  xMode: ThroughputXMode;
  chartStyle: ThroughputChartStyle;
  compareMode: ThroughputCompareMode;
  legendBy?: LegendByMode;
  theme: 'dark' | 'light';
  customTitle?: string;
  scopeBadge?: string;
  headerActions?: React.ReactNode;
  footerContent?: React.ReactNode;
}> = ({
  appData,
  currentLabel,
  bucketSecs,
  unitMode,
  xMode,
  chartStyle,
  compareMode,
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

  const baselines: BaselineAppThroughputData[] = appData.baselines || [];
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

  // When comparing multiple runs in Overlay mode with legendBy === 'testId', offer clickable run series toggles
  const overlayRunSeries = useMemo(() => {
    if (!hasBaselines || isBreakdown) return [];
    return [
      { key: 'current', label: `${currentLabel} (Current)`, color: '#06B6D4' },
      ...baselines.map((b, bIdx) => ({
        key: `base_${bIdx}`,
        label: b.label,
        color: BASELINE_COLORS[bIdx % BASELINE_COLORS.length],
      })),
    ];
  }, [hasBaselines, isBreakdown, currentLabel, baselines]);

  useEffect(() => {
    setHiddenKeys(new Set());
  }, [legendBy, compareMode, appData.appName]);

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

  // Effective compare mode: if legendBy !== 'testId' and baselines exist, side-by-side keeps each run's breakdown clean
  const effectiveCompare: ThroughputCompareMode =
    hasBaselines && (compareMode === 'side-by-side' || isBreakdown || xMode === 'clock')
      ? 'side-by-side'
      : 'overlay';

  const sharedYMax = useMemo(() => {
    let maxVal = 0;
    const scanPts = (pts: ThroughputPoint[]) => {
      for (const p of pts) {
        if (isBreakdown) {
          if (chartStyle === 'line') {
            for (const s of visibleLegendSeries) {
              const v = convertCount(p.breakdown?.[s.key] ?? 0, unitMode, bucketSecs);
              if (v > maxVal) maxVal = v;
            }
          } else {
            const sum = visibleLegendSeries.reduce(
              (acc, s) => acc + convertCount(p.breakdown?.[s.key] ?? 0, unitMode, bucketSecs),
              0
            );
            if (sum > maxVal) maxVal = sum;
          }
        } else {
          const v = convertCount(p.count, unitMode, bucketSecs);
          if (v > maxVal) maxVal = v;
        }
      }
    };
    scanPts(appData.points);
    for (const b of baselines) scanPts(b.points);
    return computeNiceMax(maxVal);
  }, [appData.points, baselines, isBreakdown, visibleLegendSeries, chartStyle, unitMode, bucketSecs]);

  // Overlay merged rows (current + baselines aligned on elapsed bucket index)
  const overlayData = useMemo(() => {
    return appData.points.map((curPt, idx) => {
      const row: Record<string, unknown> = {
        label: curPt.label,
        currentPt: curPt,
        current: hiddenKeys.has('current') ? null : convertCount(curPt.count, unitMode, bucketSecs),
      };
      if (isBreakdown && !hasBaselines) {
        for (const s of legendSeries) {
          const raw = hiddenKeys.has(s.key) ? 0 : curPt.breakdown?.[s.key] ?? 0;
          row[s.key] = convertCount(raw, unitMode, bucketSecs);
        }
      }
      baselines.forEach((b, bIdx) => {
        const bPt = b.points[idx];
        const k = `base_${bIdx}`;
        row[k] = hiddenKeys.has(k)
          ? null
          : bPt
          ? convertCount(bPt.count, unitMode, bucketSecs)
          : 0;
        row[`basePt_${bIdx}`] = bPt || null;
      });
      return row;
    });
  }, [appData.points, baselines, hiddenKeys, unitMode, bucketSecs, isBreakdown, hasBaselines, legendSeries]);

  const maxLabelLen = useMemo(
    () => appData.points.reduce((m, p) => Math.max(m, String(p.label || '').length), 5),
    [appData.points]
  );
  const xAxisHeight = Math.min(96, Math.max(54, Math.ceil(maxLabelLen * 5.8) + 22));
  const xInterval =
    appData.points.length > 36
      ? Math.max(1, Math.floor(appData.points.length / 18))
      : 'preserveStartEnd';
  const xAxisTitle =
    xMode === 'clock'
      ? `Clock Time (${fmtBucketLabel(bucketSecs)})`
      : `Elapsed (${fmtBucketLabel(bucketSecs)})`;

  const handleCopyPng = async () => {
    const res = await copyChartContainerAsPng(
      cardRef.current,
      `${appData.appName} — Throughput (${unitDisplayLabel(unitMode, bucketSecs)})`,
      theme
    );
    if (res === 'copied' || res === 'downloaded') {
      setCopyState(res);
      window.setTimeout(() => setCopyState('idle'), 1800);
    }
  };

  const clickableLegendItems = isBreakdown
    ? legendSeries
    : effectiveCompare === 'overlay' && hasBaselines
    ? overlayRunSeries
    : [];

  const overlayCommonX = (
    <XAxis
      dataKey="label"
      interval={xInterval}
      height={xAxisHeight}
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
  );

  const overlayCommonY = (
    <YAxis
      domain={[0, sharedYMax]}
      width={56}
      tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
      axisLine={{ stroke: gridStroke }}
      tickLine={false}
      tickFormatter={fmtAxisTick}
      label={{
        value: unitDisplayLabel(unitMode, bucketSecs),
        angle: -90,
        position: 'insideLeft',
        offset: 8,
        fill: tickFill,
        fontSize: 10.5,
        style: { textAnchor: 'middle' },
      }}
    />
  );

  const overlayTooltip = (
    <Tooltip
      cursor={{ fill: isLight ? 'rgba(15,23,42,0.05)' : 'rgba(255,255,255,0.05)' }}
      content={({ active, payload }) => {
        if (!active || !payload || payload.length === 0) return null;
        const row = payload[0].payload as Record<string, unknown>;
        const curPt = row.currentPt as ThroughputPoint | undefined;
        if (!curPt) return null;
        return (
          <div
            className="rounded-md border px-3 py-2 text-xs shadow-lg min-w-[220px]"
            style={{
              backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
              borderColor: isLight ? '#CBD5E1' : '#374151',
              color: isLight ? '#0F172A' : '#F9FAFB',
            }}
          >
            <div className="metric-num font-semibold text-[#06B6D4]">
              {curPt.label} · {unitDisplayLabel(unitMode, bucketSecs)}
            </div>
            <div className="mt-1.5 space-y-1 text-[11px]">
              {!isBreakdown ? (
                <>
                  {!hiddenKeys.has('current') && (
                    <div className="flex items-center justify-between gap-4">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="h-2 w-2 rounded-full bg-[#06B6D4]" />
                        <span>Current ({currentLabel})</span>
                      </span>
                      <strong className="metric-num">
                        {fmtMetricVal(convertCount(curPt.count, unitMode, bucketSecs), unitMode)}
                      </strong>
                    </div>
                  )}
                  {!hasBaselines && (
                    <div className="flex justify-between gap-4 opacity-80">
                      <span>Tx / TPS / TPM:</span>
                      <strong className="metric-num">
                        {curPt.count.toLocaleString()} · {curPt.tps} · {curPt.tpm}
                      </strong>
                    </div>
                  )}
                  {baselines.map((b, bIdx) => {
                    if (hiddenKeys.has(`base_${bIdx}`)) return null;
                    const bPt = row[`basePt_${bIdx}`] as ThroughputPoint | null;
                    if (!bPt) return null;
                    return (
                      <div
                        key={b.runId}
                        className="flex items-center justify-between gap-4 border-t border-[#1F2937]/40 pt-1"
                      >
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{
                              backgroundColor: BASELINE_COLORS[bIdx % BASELINE_COLORS.length],
                            }}
                          />
                          <span>{b.label}</span>
                        </span>
                        <strong className="metric-num">
                          {fmtMetricVal(convertCount(bPt.count, unitMode, bucketSecs), unitMode)}
                        </strong>
                      </div>
                    );
                  })}
                </>
              ) : (
                <>
                  <div className="flex justify-between gap-4">
                    <span className="opacity-75">Total:</span>
                    <strong className="metric-num">
                      {fmtMetricVal(convertCount(curPt.count, unitMode, bucketSecs), unitMode)}
                    </strong>
                  </div>
                  <div className="mt-1 space-y-0.5 border-t border-[#1F2937]/40 pt-1">
                    {visibleLegendSeries
                      .map((s) => ({
                        ...s,
                        count: curPt.breakdown?.[s.key] ?? 0,
                        val: convertCount(curPt.breakdown?.[s.key] ?? 0, unitMode, bucketSecs),
                      }))
                      .filter((x) => x.count > 0)
                      .sort((a, b) => b.count - a.count)
                      .map((it) => (
                        <div key={it.key} className="flex items-center justify-between gap-3">
                          <span className="inline-flex items-center gap-1.5 min-w-0">
                            <span
                              className="h-2 w-2 shrink-0 rounded-sm"
                              style={{ backgroundColor: it.color }}
                            />
                            <span className="max-w-[180px] truncate">{it.label}</span>
                          </span>
                          <strong className="metric-num shrink-0">
                            {fmtMetricVal(it.val, unitMode)}
                          </strong>
                        </div>
                      ))}
                  </div>
                </>
              )}
            </div>
          </div>
        );
      }}
    />
  );

  return (
    <div
      ref={cardRef}
      className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden"
    >
      {/* Card Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Activity className="h-4 w-4 text-[#06B6D4]" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
            {customTitle || `${appData.appName} — Throughput (${unitDisplayLabel(unitMode, bucketSecs)})`}
          </h3>
          {scopeBadge && (
            <span className="rounded border border-[#06B6D4]/30 bg-[#06B6D4]/10 px-2 py-0.5 text-[10px] font-medium text-[#22D3EE]">
              {scopeBadge}
            </span>
          )}
          <span className="metric-num rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10px] text-[#9CA3AF]">
            {appData.totalSamples.toLocaleString()} tx · {fmtBucketLabel(bucketSecs)} buckets
          </span>
          {baselines.map((b, bIdx) => {
            const pct = b.avgTps > 0 ? ((appData.avgTps - b.avgTps) / b.avgTps) * 100 : null;
            const improved = pct !== null && pct > 0.5;
            const regressed = pct !== null && pct < -0.5;
            return (
              <span
                key={b.runId}
                className="metric-num inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10px]"
                title={`${b.label} Avg TPS: ${b.avgTps} (${b.totalSamples.toLocaleString()} tx)`}
              >
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: BASELINE_COLORS[bIdx % BASELINE_COLORS.length] }}
                />
                <span className="text-[#9CA3AF]">vs {b.label} TPS:</span>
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
      <div className="grid grid-cols-3 gap-2 border-b border-[#1F2937]/70 bg-[#0B0F19]/40 px-4 py-2 text-[11px] sm:grid-cols-6">
        {[
          { label: 'Total Tx', value: appData.totalSamples.toLocaleString(), tone: 'text-[#F9FAFB]' },
          { label: 'Avg TPS', value: `${appData.avgTps} /s`, tone: 'text-[#22D3EE]' },
          { label: 'Peak TPS', value: `${appData.peakTps} /s`, tone: 'text-[#06B6D4]' },
          { label: 'Avg TPM', value: `${appData.avgTpm.toLocaleString()} /m`, tone: 'text-[#10B981]' },
          { label: 'Peak TPM', value: `${appData.peakTpm.toLocaleString()} /m`, tone: 'text-[#F59E0B]' },
          { label: 'Duration', value: fmtDuration(appData.durationSecs), tone: 'text-[#9CA3AF]' },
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
            Legend (
            {isBreakdown
              ? legendBy === 'app'
                ? 'Application'
                : legendBy === 'scenario'
                ? 'Scenario'
                : 'Transaction'
              : 'Test ID'}
            ):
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

      {/* Chart Body */}
      <div className={effectiveCompare === 'side-by-side' ? 'px-2 pb-3 pt-1' : 'p-4'}>
        {effectiveCompare === 'side-by-side' ? (
          <div className="flex flex-nowrap overflow-x-auto divide-x divide-[#1F2937] rounded-md border border-[#1F2937]/80 bg-[#0B0F19]/35">
            <SingleThroughputPanel
              testIdLabel={currentLabel}
              isCurrent={true}
              subtitle={`${appData.totalSamples.toLocaleString()} tx · Avg ${appData.avgTps} TPS · Peak ${appData.peakTps} TPS`}
              color="#06B6D4"
              points={appData.points}
              bucketSecs={bucketSecs}
              unitMode={unitMode}
              xMode={xMode}
              chartStyle={chartStyle}
              yMax={sharedYMax}
              showYAxis={true}
              theme={theme}
              legendSeries={legendSeries}
              hiddenKeys={hiddenKeys}
            />
            {baselines.map((b, bIdx) => {
              const deltaTpsPct =
                b.avgTps > 0 ? ((appData.avgTps - b.avgTps) / b.avgTps) * 100 : null;
              return (
                <SingleThroughputPanel
                  key={b.runId}
                  testIdLabel={b.label}
                  isCurrent={false}
                  deltaTpsPct={deltaTpsPct}
                  subtitle={`${b.totalSamples.toLocaleString()} tx · Avg ${b.avgTps} TPS · Peak ${b.peakTps} TPS`}
                  color={BASELINE_COLORS[bIdx % BASELINE_COLORS.length]}
                  points={b.points}
                  bucketSecs={bucketSecs}
                  unitMode={unitMode}
                  xMode={xMode}
                  chartStyle={chartStyle}
                  yMax={sharedYMax}
                  showYAxis={false}
                  theme={theme}
                  legendSeries={legendSeries}
                  hiddenKeys={hiddenKeys}
                />
              );
            })}
          </div>
        ) : (
          <div className="h-[340px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              {chartStyle === 'line' ? (
                <LineChart data={overlayData} margin={{ top: 14, right: 20, left: 6, bottom: 8 }}>
                  <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                  {overlayCommonX}
                  {overlayCommonY}
                  {overlayTooltip}
                  {isBreakdown ? (
                    visibleLegendSeries.map((s) => (
                      <Line
                        key={s.key}
                        type="monotone"
                        dataKey={s.key}
                        name={s.label}
                        stroke={s.color}
                        strokeWidth={2}
                        dot={appData.points.length <= 20}
                        isAnimationActive={false}
                      />
                    ))
                  ) : (
                    <>
                      {!hiddenKeys.has('current') && (
                        <Line
                          type="monotone"
                          dataKey="current"
                          name={`Current (${currentLabel})`}
                          stroke="#06B6D4"
                          strokeWidth={2.2}
                          dot={appData.points.length <= 20}
                          isAnimationActive={false}
                        />
                      )}
                      {baselines.map((b, bIdx) =>
                        hiddenKeys.has(`base_${bIdx}`) ? null : (
                          <Line
                            key={b.runId}
                            type="monotone"
                            dataKey={`base_${bIdx}`}
                            name={b.label}
                            stroke={BASELINE_COLORS[bIdx % BASELINE_COLORS.length]}
                            strokeWidth={1.9}
                            dot={false}
                            isAnimationActive={false}
                          />
                        )
                      )}
                    </>
                  )}
                </LineChart>
              ) : chartStyle === 'area' ? (
                <AreaChart data={overlayData} margin={{ top: 14, right: 20, left: 6, bottom: 8 }}>
                  <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                  {overlayCommonX}
                  {overlayCommonY}
                  {overlayTooltip}
                  {isBreakdown ? (
                    visibleLegendSeries.map((s) => (
                      <Area
                        key={s.key}
                        type="monotone"
                        stackId="tp"
                        dataKey={s.key}
                        name={s.label}
                        stroke={s.color}
                        fill={s.color}
                        fillOpacity={0.22}
                        strokeWidth={1.8}
                        isAnimationActive={false}
                      />
                    ))
                  ) : (
                    <>
                      {!hiddenKeys.has('current') && (
                        <Area
                          type="monotone"
                          dataKey="current"
                          name={`Current (${currentLabel})`}
                          stroke="#06B6D4"
                          fill="#06B6D4"
                          fillOpacity={0.18}
                          strokeWidth={2.2}
                          isAnimationActive={false}
                        />
                      )}
                      {baselines.map((b, bIdx) =>
                        hiddenKeys.has(`base_${bIdx}`) ? null : (
                          <Area
                            key={b.runId}
                            type="monotone"
                            dataKey={`base_${bIdx}`}
                            name={b.label}
                            stroke={BASELINE_COLORS[bIdx % BASELINE_COLORS.length]}
                            fill={BASELINE_COLORS[bIdx % BASELINE_COLORS.length]}
                            fillOpacity={0.12}
                            strokeWidth={1.8}
                            isAnimationActive={false}
                          />
                        )
                      )}
                    </>
                  )}
                </AreaChart>
              ) : (
                <BarChart
                  data={overlayData}
                  margin={{ top: 14, right: 20, left: 6, bottom: 8 }}
                  barCategoryGap={hasBaselines ? '12%' : '8%'}
                >
                  <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                  {overlayCommonX}
                  {overlayCommonY}
                  {overlayTooltip}
                  {isBreakdown ? (
                    visibleLegendSeries.map((s) => (
                      <Bar
                        key={s.key}
                        stackId="tp"
                        dataKey={s.key}
                        name={s.label}
                        fill={s.color}
                        isAnimationActive={false}
                      />
                    ))
                  ) : (
                    <>
                      {!hiddenKeys.has('current') && (
                        <Bar
                          dataKey="current"
                          name={`Current (${currentLabel})`}
                          fill="#06B6D4"
                          radius={[3, 3, 0, 0]}
                          isAnimationActive={false}
                        />
                      )}
                      {baselines.map((b, bIdx) =>
                        hiddenKeys.has(`base_${bIdx}`) ? null : (
                          <Bar
                            key={b.runId}
                            dataKey={`base_${bIdx}`}
                            name={b.label}
                            fill={BASELINE_COLORS[bIdx % BASELINE_COLORS.length]}
                            radius={[3, 3, 0, 0]}
                            isAnimationActive={false}
                          />
                        )
                      )}
                    </>
                  )}
                </BarChart>
              )}
            </ResponsiveContainer>
          </div>
        )}

        {/* Footer Meta */}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-[#9CA3AF]">
          <span>
            {hasBaselines
              ? `${1 + baselines.length} Test IDs · ${
                  effectiveCompare === 'side-by-side' ? 'Side-by-Side (Shared Y-axis)' : 'Overlay'
                }`
              : `${appData.points.length} intervals (${fmtBucketLabel(bucketSecs)} each)`}
          </span>
          <span className="metric-num">
            X: {xAxisTitle} · Y: {unitDisplayLabel(unitMode, bucketSecs)}
          </span>
        </div>
      </div>

      {footerContent}
    </div>
  );
};

interface ThroughputDiagnosticTabProps {
  run: PerformanceTestRun;
  baselineRuns: PerformanceTestRun[];
  theme: 'dark' | 'light';
  localAppFilter: MultiFilterState;
  localScenarioFilter: MultiFilterState;
  localEndpointFilter: MultiFilterState;
  localScopeLabel: string;
  onChartSaved: (chart: SavedDiagnosticChart, showInReport: boolean) => void;
}

export const ThroughputDiagnosticTab: React.FC<ThroughputDiagnosticTabProps> = ({
  run,
  baselineRuns,
  theme,
  localAppFilter,
  localScenarioFilter,
  localEndpointFilter,
  localScopeLabel,
  onChartSaved,
}) => {
  const [bucketSecs, setBucketSecs] = useState<number>(60);
  const [customBucketInput, setCustomBucketInput] = useState<string>('60');
  const [unitMode, setUnitMode] = useState<ThroughputUnitMode>('bucket');
  const [xMode, setXMode] = useState<ThroughputXMode>('elapsed');
  const [chartStyle, setChartStyle] = useState<ThroughputChartStyle>('line');
  const [compareMode, setCompareMode] = useState<ThroughputCompareMode>('overlay');
  const [legendBy, setLegendBy] = useState<LegendByMode>('testId');
  const [selectedApp, setSelectedApp] = useState<string>('ALL');
  const [customTitle, setCustomTitle] = useState<string>('');
  const [savingChart, setSavingChart] = useState<boolean>(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [payload, setPayload] = useState<DiagnosticThroughputPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedApp('ALL');
  }, [run.id]);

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
      setError('Throughput diagnostics require a DuckDB Vault run.');
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    const loadThroughput = async () => {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams();
        params.set('bucketSecs', String(bucketSecs));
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
          `/api/runs/${encodeURIComponent(run.id)}/throughput?${params.toString()}`,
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
          bucketSecs: data.bucketSecs,
          xMode: data.xMode === 'clock' ? 'clock' : 'elapsed',
          legendBy: data.legendBy || legendBy,
          apps: Array.isArray(data.apps) ? data.apps : [],
        });
      } catch (err: unknown) {
        if (cancelled) return;
        if ((err as { name?: string })?.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Failed to load throughput data.');
        setPayload(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    loadThroughput();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [run.id, run.source, baselineIdsKey, bucketSecs, xMode, legendBy, filterSig]);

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
    return `${scopePart} — Throughput (${unitDisplayLabel(unitMode, bucketSecs)})`;
  }, [selectedApp, visibleApps, localScopeLabel, unitMode, bucketSecs]);

  const handleSaveToCustomCharts = async () => {
    if (!payload || visibleApps.length === 0) return;
    setSavingChart(true);
    setSavedNotice(null);
    try {
      const filteredPayload: DiagnosticThroughputPayload = {
        ...payload,
        apps: visibleApps,
      };
      const titleToSave = customTitle.trim() || suggestedTitle;
      const res = await fetch('/api/diagnostic-charts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runId: run.id,
          chartType: 'throughput',
          title: titleToSave,
          scopeLabel: localScopeLabel,
          config: {
            bucketSecs: payload.bucketSecs,
            unitMode,
            xMode: payload.xMode,
            chartStyle,
            compareMode,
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
      setError(err instanceof Error ? err.message : 'Failed to save throughput chart.');
    } finally {
      setSavingChart(false);
    }
  };

  const currentLabel = shortRunCode(run);

  return (
    <div className="space-y-3">
      {/* Controls & Save Bar */}
      <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-3.5 space-y-3">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          {/* Interval Presets + Custom sec */}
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
                className="metric-num w-[64px] rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[11px] text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                aria-label="Custom bucket interval in seconds"
                title="Custom interval in seconds (1–3600)"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[11px] font-medium text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
              >
                <RefreshCw className="h-3 w-3" />
                s
              </button>
            </form>
          </div>

          {/* Metric / Unit Toggle */}
          <div className="flex items-center gap-1.5">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Metric:
            </span>
            {(
              [
                { id: 'bucket', label: `Tx / ${fmtBucketLabel(bucketSecs)}` },
                { id: 'tps', label: 'TPS (tx/s)' },
                { id: 'tpm', label: 'TPM (tx/m)' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setUnitMode(opt.id)}
                className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                  unitMode === opt.id
                    ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* X-Axis Mode */}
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

          {/* Chart Style */}
          <div className="flex items-center gap-1.5">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Mark:
            </span>
            {(
              [
                { id: 'line', label: 'Line', Icon: LineChartIcon },
                { id: 'area', label: 'Area', Icon: AreaChartIcon },
                { id: 'bar', label: 'Bar', Icon: BarChart3 },
              ] as const
            ).map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setChartStyle(id)}
                className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                  chartStyle === id
                    ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                }`}
              >
                <Icon className="h-3 w-3" />
                {label}
              </button>
            ))}
          </div>

          {/* Compare Mode when baselines active */}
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
                title="Overlay all Test IDs on a single shared X & Y chart"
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
                title="Separate side-by-side panels per Test ID sharing the same Y-axis"
              >
                <Columns2 className="h-3 w-3" />
                Side-by-Side
              </button>
            </div>
          )}

          {/* Legend By */}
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
            aria-label="Custom throughput chart title"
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
          Computing {fmtBucketLabel(bucketSecs)} throughput series from DuckDB...
        </div>
      ) : error ? (
        <div className="flex items-center gap-2 rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 px-4 py-4 text-xs text-[#FCA5A5]">
          <AlertCircle className="h-4 w-4 shrink-0 text-[#EF4444]" />
          <span>{error}</span>
        </div>
      ) : visibleApps.length === 0 ? (
        <div className="rounded-lg border border-[#1F2937] bg-[#111827] px-4 py-12 text-center text-xs text-[#9CA3AF]">
          No transaction samples found in the selected local scope to build a throughput chart.
        </div>
      ) : (
        <div className="space-y-3">
          {visibleApps.map((appData) => (
            <AppThroughputCard
              key={appData.appName}
              appData={appData}
              currentLabel={currentLabel}
              bucketSecs={payload?.bucketSecs ?? bucketSecs}
              unitMode={unitMode}
              xMode={payload?.xMode ?? xMode}
              chartStyle={chartStyle}
              compareMode={compareMode}
              legendBy={payload?.legendBy || legendBy}
              theme={theme}
              scopeBadge={localScopeLabel !== 'All Applications' ? localScopeLabel : undefined}
            />
          ))}
        </div>
      )}
    </div>
  );
};
