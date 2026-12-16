import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Camera,
  Check,
  Clock,
  Columns2,
  Flame,
  Gauge,
  Layers,
  Loader2,
  Network,
  PlusCircle,
  SlidersHorizontal,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { MultiFilterState } from './MultiSelectFilter';
import { PerformanceTestRun } from '../types/performance';
import { copyChartContainerAsPng } from '../utils/chartExport';
import {
  AdvancedDiagnosticKind,
  AppErrorsOverTimeData,
  AppLatencyBreakdownData,
  AppNetworkPayloadData,
  AppPercentileProfileData,
  AppScalabilityData,
  AppTopBottlenecksData,
  BottleneckRankBy,
  BottleneckTxItem,
  DiagnosticErrorsOverTimePayload,
  DiagnosticLatencyBreakdownPayload,
  DiagnosticNetworkPayloadPayload,
  DiagnosticPercentilesPayload,
  DiagnosticScalabilityPayload,
  DiagnosticTopBottlenecksPayload,
  NetworkUnitMode,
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

const BASELINE_COLORS = ['#A855F7', '#EC4899', '#14B8A6', '#94A3B8'];

function fmtBucketLabel(secs: number): string {
  if (secs >= 60 && secs % 60 === 0) return `${secs / 60}m`;
  return `${secs}s`;
}

function fmtNumTick(v: number): string {
  if (!Number.isFinite(v)) return '0';
  if (v >= 10000) return `${(v / 1000).toFixed(0)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function computeNiceMax(maxVal: number, minFloor = 1): number {
  const raw = Math.max(maxVal * 1.12, minFloor);
  const mag = Math.pow(10, Math.floor(Math.log10(raw / 4 || 1)));
  const norm = raw / 4 / mag;
  const niceStep = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  return Number((Math.ceil(raw / niceStep) * niceStep).toFixed(2));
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
}> = ({ x = 0, y = 0, payload, tickFill }) => {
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

// Reusable compact panel header for synchronized side-by-side panels
const SideBySidePanelHeader: React.FC<{
  label: string;
  isCurrent: boolean;
  color: string;
  subtitle: string;
  showYAxis: boolean;
  deltaPct?: number | null;
  higherIsBetter?: boolean;
}> = ({ label, isCurrent, color, subtitle, showYAxis, deltaPct, higherIsBetter = false }) => {
  const improved =
    deltaPct !== null &&
    deltaPct !== undefined &&
    (higherIsBetter ? deltaPct > 0.5 : deltaPct < -0.5);
  const regressed =
    deltaPct !== null &&
    deltaPct !== undefined &&
    (higherIsBetter ? deltaPct < -0.5 : deltaPct > 0.5);

  return (
    <div className={`mb-1.5 space-y-0.5 ${showYAxis ? 'pl-[54px]' : 'pl-4'}`}>
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ backgroundColor: color }} />
          <span className="metric-num truncate text-xs font-bold text-[#F9FAFB]">{label}</span>
          {isCurrent && (
            <span className="rounded bg-[#06B6D4]/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-[#22D3EE]">
              Current
            </span>
          )}
        </div>
        {!isCurrent && deltaPct !== null && deltaPct !== undefined && (
          <span
            className={`metric-num rounded px-1.5 py-0.5 text-[9.5px] font-semibold ${
              improved
                ? 'bg-[#10B981]/15 text-[#10B981]'
                : regressed
                ? 'bg-[#EF4444]/15 text-[#EF4444]'
                : 'bg-[#1F2937] text-[#9CA3AF]'
            }`}
          >
            Cur {deltaPct > 0 ? '+' : ''}
            {deltaPct.toFixed(1)}%
          </span>
        )}
      </div>
      <div className="metric-num truncate text-[10px] text-[#9CA3AF]">{subtitle}</div>
    </div>
  );
};

// =========================================================================
// 1. LATENCY BREAKDOWN CARD (Connect vs Server TTFB vs Content Download)
// =========================================================================
export const AppLatencyBreakdownCard: React.FC<{
  appData: AppLatencyBreakdownData;
  currentLabel?: string;
  viewMode: 'over-time' | 'by-transaction';
  bucketSecs: number;
  xMode: ThroughputXMode;
  theme: 'dark' | 'light';
  customTitle?: string;
  scopeBadge?: string;
  headerActions?: React.ReactNode;
  footerContent?: React.ReactNode;
}> = ({
  appData,
  currentLabel = 'Current',
  viewMode,
  bucketSecs,
  xMode,
  theme,
  customTitle,
  scopeBadge,
  headerActions,
  footerContent,
}) => {
  const cardRef = useRef<HTMLDivElement>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'downloaded'>('idle');
  const isLight = theme === 'light';
  const gridStroke = isLight ? '#E2E8F0' : '#1F2937';
  const tickFill = isLight ? '#475569' : '#9CA3AF';
  const baselines = appData.baselines || [];
  const hasBaselines = baselines.length > 0;

  const panels = useMemo(
    () => [
      {
        key: 'current',
        label: currentLabel,
        isCurrent: true,
        color: '#06B6D4',
        avgTotalMs: appData.avgTotalMs,
        subtitle: `Avg ${Math.round(appData.avgTotalMs)}ms · Conn ${appData.connectPct}% · TTFB ${appData.ttfbPct}% · DL ${appData.downloadPct}%`,
        points: appData.points,
      },
      ...baselines.map((b, idx) => ({
        key: b.runId,
        label: b.label,
        isCurrent: false,
        color: BASELINE_COLORS[idx % BASELINE_COLORS.length],
        avgTotalMs: b.avgTotalMs,
        deltaPct: b.avgTotalMs > 0 ? ((appData.avgTotalMs - b.avgTotalMs) / b.avgTotalMs) * 100 : null,
        subtitle: `Avg ${Math.round(b.avgTotalMs)}ms · Conn ${b.connectPct}% · TTFB ${b.ttfbPct}% · DL ${b.downloadPct}%`,
        points: b.points,
      })),
    ],
    [appData, baselines, currentLabel]
  );

  const sharedMaxMs = useMemo(() => {
    let m = 0;
    for (const p of panels) {
      for (const pt of p.points) {
        const tot = pt.connectMs + pt.ttfbMs + pt.downloadMs;
        if (tot > m) m = tot;
      }
    }
    return computeNiceMax(m, 10);
  }, [panels]);

  const handleCopyPng = async () => {
    const res = await copyChartContainerAsPng(
      cardRef.current,
      `${appData.appName} — Latency Breakdown`,
      theme
    );
    if (res === 'copied' || res === 'downloaded') {
      setCopyState(res);
      window.setTimeout(() => setCopyState('idle'), 1800);
    }
  };

  const xAxisTitle =
    xMode === 'clock'
      ? `Clock Time (${fmtBucketLabel(bucketSecs)})`
      : `Elapsed (${fmtBucketLabel(bucketSecs)})`;
  const maxTxRows = panels.reduce((m, p) => Math.max(m, p.points.length), 0);
  const barHeight = Math.max(280, Math.min(620, maxTxRows * 30 + 60));

  return (
    <div ref={cardRef} className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Layers className="h-4 w-4 text-[#06B6D4]" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
            {customTitle ||
              `${appData.appName} — Latency Breakdown (${
                viewMode === 'by-transaction' ? 'By Transaction' : 'Over Time'
              })`}
          </h3>
          {scopeBadge && (
            <span className="rounded border border-[#06B6D4]/30 bg-[#06B6D4]/10 px-2 py-0.5 text-[10px] font-medium text-[#22D3EE]">
              {scopeBadge}
            </span>
          )}
          <span className="metric-num rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10px] text-[#9CA3AF]">
            {appData.totalSamples.toLocaleString()} tx
          </span>
        </div>
        <div className="no-print flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopyPng}
            className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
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

      {/* KPI Breakdown Strip */}
      <div className="grid grid-cols-2 gap-2 border-b border-[#1F2937]/70 bg-[#0B0F19]/40 px-4 py-2 text-[11px] sm:grid-cols-4">
        {[
          { label: 'Avg Total RT', value: `${Math.round(appData.avgTotalMs).toLocaleString()} ms`, tone: 'text-[#F9FAFB]' },
          { label: 'TCP/TLS Connect', value: `${Math.round(appData.avgConnectMs)} ms (${appData.connectPct}%)`, tone: 'text-[#A855F7]' },
          { label: 'Server Wait (TTFB)', value: `${Math.round(appData.avgTtfbMs)} ms (${appData.ttfbPct}%)`, tone: 'text-[#06B6D4]' },
          { label: 'Content Download', value: `${Math.round(appData.avgDownloadMs)} ms (${appData.downloadPct}%)`, tone: 'text-[#F59E0B]' },
        ].map((item) => (
          <div key={item.label} className="min-w-0">
            <div className="text-[9.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              {item.label}
            </div>
            <div className={`metric-num font-semibold ${item.tone}`}>{item.value}</div>
          </div>
        ))}
      </div>
      {appData.avgTotalMs > 0 && appData.avgConnectMs === 0 && appData.avgTtfbMs === 0 && (
        <div className="border-b border-[#F59E0B]/25 bg-[#F59E0B]/5 px-4 py-1.5 text-[11px] text-[#FCD34D]">
          Connect and Server Wait (TTFB) telemetry were not captured by this source tool — 100% of elapsed response time is attributed to Content Download.
        </div>
      )}

      {/* Shared Legend Strip for Side-by-Side */}
      {hasBaselines && (
        <div className="flex flex-wrap items-center gap-4 border-b border-[#1F2937]/70 bg-[#0B0F19]/25 px-4 py-1.5 text-[10.5px] text-[#D1D5DB]">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#A855F7]" /> TCP/TLS Connect
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#06B6D4]" /> Server Wait (TTFB)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#F59E0B]" /> Content Download
          </span>
          <span className="ml-auto text-[10px] text-[#9CA3AF]">Side-by-Side · Shared Scale</span>
        </div>
      )}

      <div className={hasBaselines ? 'px-2 pb-3 pt-1' : 'p-4'}>
        <div
          className={
            hasBaselines
              ? 'flex flex-nowrap overflow-x-auto divide-x divide-[#1F2937] rounded-md border border-[#1F2937]/80 bg-[#0B0F19]/35'
              : 'w-full'
          }
        >
          {panels.map((panel, pIdx) => {
            const showY = pIdx === 0;
            const xInterval =
              panel.points.length > 24
                ? Math.max(1, Math.floor(panel.points.length / 12))
                : 'preserveStartEnd';
            return (
              <div
                key={panel.key}
                data-panel-title={hasBaselines ? panel.label : undefined}
                className={
                  hasBaselines
                    ? showY
                      ? 'min-w-[320px] flex-[1.15] py-2.5 pl-2 pr-1.5'
                      : 'min-w-[260px] flex-1 py-2.5 px-1.5'
                    : 'w-full'
                }
              >
                {hasBaselines && (
                  <SideBySidePanelHeader
                    label={panel.label}
                    isCurrent={panel.isCurrent}
                    color={panel.color}
                    subtitle={panel.subtitle}
                    showYAxis={showY || viewMode === 'by-transaction'}
                    deltaPct={'deltaPct' in panel ? panel.deltaPct : null}
                  />
                )}
                {viewMode === 'by-transaction' ? (
                  <div style={{ height: barHeight }} className="w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={panel.points}
                        layout="vertical"
                        margin={{ top: 8, right: 18, left: 10, bottom: 16 }}
                      >
                        <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" horizontal={false} />
                        <XAxis
                          type="number"
                          domain={[0, sharedMaxMs]}
                          tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                          axisLine={{ stroke: gridStroke }}
                          tickLine={false}
                          tickFormatter={fmtNumTick}
                          label={{
                            value: 'Avg Latency (ms)',
                            position: 'insideBottom',
                            offset: -8,
                            fill: tickFill,
                            fontSize: 10,
                          }}
                        />
                        <YAxis
                          type="category"
                          dataKey="label"
                          width={hasBaselines ? 150 : 200}
                          tick={{ fill: tickFill, fontSize: 9.5 }}
                          axisLine={{ stroke: gridStroke }}
                          tickLine={false}
                          tickFormatter={(v: string) =>
                            v.length > (hasBaselines ? 22 : 30)
                              ? `${v.slice(0, hasBaselines ? 20 : 28)}…`
                              : v
                          }
                        />
                        <Tooltip
                          contentStyle={{
                            backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                            borderColor: isLight ? '#CBD5E1' : '#374151',
                            borderRadius: 8,
                            fontSize: 11,
                          }}
                          formatter={(val: number, name: string) => [`${Math.round(Number(val))} ms`, name]}
                        />
                        {!hasBaselines && <Legend wrapperStyle={{ fontSize: 11 }} />}
                        <Bar dataKey="connectMs" stackId="lat" name="TCP/TLS Connect" fill="#A855F7" isAnimationActive={false} />
                        <Bar dataKey="ttfbMs" stackId="lat" name="Server Wait (TTFB)" fill="#06B6D4" isAnimationActive={false} />
                        <Bar
                          dataKey="downloadMs"
                          stackId="lat"
                          name="Content Download"
                          fill="#F59E0B"
                          radius={[0, 3, 3, 0]}
                          isAnimationActive={false}
                        />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                ) : (
                  <div className={hasBaselines ? 'h-[290px] w-full' : 'h-[340px] w-full'}>
                    <ResponsiveContainer width="100%" height="100%">
                      <AreaChart
                        data={panel.points}
                        margin={{ top: 12, right: 14, left: showY ? 6 : 16, bottom: 8 }}
                      >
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
                          domain={[0, sharedMaxMs]}
                          hide={!showY}
                          width={showY ? 56 : 0}
                          tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                          axisLine={showY ? { stroke: gridStroke } : false}
                          tickLine={false}
                          tickFormatter={fmtNumTick}
                          label={
                            showY
                              ? {
                                  value: 'Avg Latency (ms)',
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
                          contentStyle={{
                            backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                            borderColor: isLight ? '#CBD5E1' : '#374151',
                            borderRadius: 8,
                            fontSize: 11,
                          }}
                          formatter={(val: number, name: string) => [`${Math.round(Number(val))} ms`, name]}
                        />
                        {!hasBaselines && <Legend wrapperStyle={{ fontSize: 11 }} />}
                        <Area type="monotone" dataKey="connectMs" stackId="lat" name="TCP/TLS Connect" stroke="#A855F7" fill="#A855F7" fillOpacity={0.35} isAnimationActive={false} />
                        <Area type="monotone" dataKey="ttfbMs" stackId="lat" name="Server Wait (TTFB)" stroke="#06B6D4" fill="#06B6D4" fillOpacity={0.35} isAnimationActive={false} />
                        <Area type="monotone" dataKey="downloadMs" stackId="lat" name="Content Download" stroke="#F59E0B" fill="#F59E0B" fillOpacity={0.35} isAnimationActive={false} />
                      </AreaChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
      {footerContent}
    </div>
  );
};

// =========================================================================
// 2. SCALABILITY / KNEE OF THE CURVE CARD (Active VUs vs TPS & P95)
// =========================================================================
export const AppScalabilityCard: React.FC<{
  appData: AppScalabilityData;
  currentLabel?: string;
  xAxisMode: 'vus' | 'time';
  bucketSecs: number;
  slaP95Ms: number;
  rtSlaEnabled: boolean;
  theme: 'dark' | 'light';
  customTitle?: string;
  scopeBadge?: string;
  headerActions?: React.ReactNode;
  footerContent?: React.ReactNode;
}> = ({
  appData,
  currentLabel = 'Current',
  xAxisMode,
  bucketSecs,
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
  const isLight = theme === 'light';
  const gridStroke = isLight ? '#E2E8F0' : '#1F2937';
  const tickFill = isLight ? '#475569' : '#9CA3AF';
  const baselines = appData.baselines || [];
  const hasBaselines = baselines.length > 0;

  const panels = useMemo(
    () => [
      {
        key: 'current',
        label: currentLabel,
        isCurrent: true,
        color: '#06B6D4',
        subtitle: `Peak ${appData.peakVus} VUs · ${appData.peakTps} TPS · P95 ${Math.round(appData.peakP95Ms)}ms`,
        points: appData.points,
      },
      ...baselines.map((b, idx) => ({
        key: b.runId,
        label: b.label,
        isCurrent: false,
        color: BASELINE_COLORS[idx % BASELINE_COLORS.length],
        deltaPct: b.peakTps > 0 ? ((appData.peakTps - b.peakTps) / b.peakTps) * 100 : null,
        subtitle: `Peak ${b.peakVus} VUs · ${b.peakTps} TPS · P95 ${Math.round(b.peakP95Ms)}ms`,
        points: b.points,
      })),
    ],
    [appData, baselines, currentLabel]
  );

  const { sharedMaxLeft, sharedMaxRight } = useMemo(() => {
    let mLeft = 0;
    let mRight = 0;
    for (const p of panels) {
      for (const pt of p.points) {
        if (pt.tps > mLeft) mLeft = pt.tps;
        if (xAxisMode === 'time' && pt.activeVus > mLeft) mLeft = pt.activeVus;
        if (pt.p95Ms > mRight) mRight = pt.p95Ms;
      }
    }
    return { sharedMaxLeft: computeNiceMax(mLeft, 1), sharedMaxRight: computeNiceMax(mRight, 10) };
  }, [panels, xAxisMode]);

  const handleCopyPng = async () => {
    const res = await copyChartContainerAsPng(
      cardRef.current,
      `${appData.appName} — Scalability (Knee of the Curve)`,
      theme
    );
    if (res === 'copied' || res === 'downloaded') {
      setCopyState(res);
      window.setTimeout(() => setCopyState('idle'), 1800);
    }
  };

  return (
    <div ref={cardRef} className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Gauge className="h-4 w-4 text-[#06B6D4]" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
            {customTitle ||
              `${appData.appName} — Scalability (${
                xAxisMode === 'vus' ? 'Active VUs vs TPS & P95' : 'Load vs TPS & P95 Over Time'
              })`}
          </h3>
          {scopeBadge && (
            <span className="rounded border border-[#06B6D4]/30 bg-[#06B6D4]/10 px-2 py-0.5 text-[10px] font-medium text-[#22D3EE]">
              {scopeBadge}
            </span>
          )}
        </div>
        <div className="no-print flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopyPng}
            className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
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

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-2 border-b border-[#1F2937]/70 bg-[#0B0F19]/40 px-4 py-2 text-[11px] sm:grid-cols-4">
        {[
          { label: 'Total Tx', value: appData.totalSamples.toLocaleString(), tone: 'text-[#F9FAFB]' },
          { label: 'Peak Active VUs', value: appData.peakVus.toLocaleString(), tone: 'text-[#A855F7]' },
          { label: 'Peak Throughput', value: `${appData.peakTps} TPS`, tone: 'text-[#06B6D4]' },
          { label: 'Peak Bucket P95', value: `${Math.round(appData.peakP95Ms).toLocaleString()} ms`, tone: 'text-[#F59E0B]' },
        ].map((item) => (
          <div key={item.label} className="min-w-0">
            <div className="text-[9.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              {item.label}
            </div>
            <div className={`metric-num font-semibold ${item.tone}`}>{item.value}</div>
          </div>
        ))}
      </div>
      {appData.peakVus === 0 && (
        <div className="border-b border-[#F59E0B]/25 bg-[#F59E0B]/5 px-4 py-1.5 text-[11px] text-[#FCD34D]">
          Virtual User concurrency was not reported by this source tool — switch the X-Axis to <strong>Elapsed Time</strong> to inspect throughput vs. latency over time.
        </div>
      )}

      {hasBaselines && (
        <div className="flex flex-wrap items-center gap-4 border-b border-[#1F2937]/70 bg-[#0B0F19]/25 px-4 py-1.5 text-[10.5px] text-[#D1D5DB]">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#06B6D4]" /> Throughput (TPS, left axis)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#F59E0B]" /> P95 Latency (ms, right axis)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#10B981]" /> P50 Latency (ms)
          </span>
          <span className="ml-auto text-[10px] text-[#9CA3AF]">Side-by-Side · Shared Dual Axes</span>
        </div>
      )}

      <div className={hasBaselines ? 'px-2 pb-3 pt-1' : 'p-4'}>
        <div
          className={
            hasBaselines
              ? 'flex flex-nowrap overflow-x-auto divide-x divide-[#1F2937] rounded-md border border-[#1F2937]/80 bg-[#0B0F19]/35'
              : 'w-full'
          }
        >
          {panels.map((panel, pIdx) => {
            const showLeftY = pIdx === 0;
            const showRightY = pIdx === panels.length - 1;
            const xInterval =
              panel.points.length > 22
                ? Math.max(1, Math.floor(panel.points.length / 10))
                : 'preserveStartEnd';
            return (
              <div
                key={panel.key}
                data-panel-title={hasBaselines ? panel.label : undefined}
                className={
                  hasBaselines
                    ? showLeftY || showRightY
                      ? 'min-w-[310px] flex-[1.12] py-2.5 px-1.5'
                      : 'min-w-[260px] flex-1 py-2.5 px-1.5'
                    : 'w-full'
                }
              >
                {hasBaselines && (
                  <SideBySidePanelHeader
                    label={panel.label}
                    isCurrent={panel.isCurrent}
                    color={panel.color}
                    subtitle={panel.subtitle}
                    showYAxis={showLeftY}
                    deltaPct={'deltaPct' in panel ? panel.deltaPct : null}
                    higherIsBetter={true}
                  />
                )}
                <div className={hasBaselines ? 'h-[300px] w-full' : 'h-[350px] w-full'}>
                  <ResponsiveContainer width="100%" height="100%">
                    <ComposedChart
                      data={panel.points}
                      margin={{ top: 14, right: showRightY ? 12 : 16, left: showLeftY ? 6 : 16, bottom: 8 }}
                    >
                      <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                      <XAxis
                        dataKey="label"
                        interval={xInterval}
                        height={70}
                        axisLine={{ stroke: gridStroke }}
                        tickLine={false}
                        tick={(props: { x?: number; y?: number; payload?: { value?: string | number } }) => (
                          <VerticalXAxisTick {...props} tickFill={tickFill} />
                        )}
                        label={{
                          value:
                            xAxisMode === 'vus'
                              ? 'Active Virtual Users'
                              : `Elapsed (${fmtBucketLabel(bucketSecs)})`,
                          position: 'insideBottom',
                          offset: -2,
                          fill: tickFill,
                          fontSize: 9.5,
                          fontWeight: 600,
                        }}
                      />
                      <YAxis
                        yAxisId="left"
                        domain={[0, sharedMaxLeft]}
                        hide={!showLeftY}
                        width={showLeftY ? 54 : 0}
                        tick={{ fill: '#06B6D4', fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                        axisLine={showLeftY ? { stroke: gridStroke } : false}
                        tickLine={false}
                        tickFormatter={fmtNumTick}
                        label={
                          showLeftY
                            ? {
                                value: 'Throughput (TPS)',
                                angle: -90,
                                position: 'insideLeft',
                                offset: 8,
                                fill: '#06B6D4',
                                fontSize: 10,
                                style: { textAnchor: 'middle' },
                              }
                            : undefined
                        }
                      />
                      <YAxis
                        yAxisId="right"
                        orientation="right"
                        domain={[0, sharedMaxRight]}
                        hide={!showRightY}
                        width={showRightY ? 56 : 0}
                        tick={{ fill: '#F59E0B', fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                        axisLine={showRightY ? { stroke: gridStroke } : false}
                        tickLine={false}
                        tickFormatter={fmtNumTick}
                        label={
                          showRightY
                            ? {
                                value: 'Response Time (ms)',
                                angle: 90,
                                position: 'insideRight',
                                offset: 8,
                                fill: '#F59E0B',
                                fontSize: 10,
                                style: { textAnchor: 'middle' },
                              }
                            : undefined
                        }
                      />
                      <Tooltip
                        contentStyle={{
                          backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                          borderColor: isLight ? '#CBD5E1' : '#374151',
                          borderRadius: 8,
                          fontSize: 11,
                        }}
                      />
                      {!hasBaselines && <Legend wrapperStyle={{ fontSize: 11 }} />}
                      {rtSlaEnabled && slaP95Ms > 0 && (
                        <ReferenceLine
                          yAxisId="right"
                          y={slaP95Ms}
                          stroke="#EF4444"
                          strokeDasharray="5 3"
                          strokeWidth={1.3}
                        />
                      )}
                      {xAxisMode === 'time' && (
                        <Area
                          yAxisId="left"
                          type="monotone"
                          dataKey="activeVus"
                          name="Active VUs"
                          stroke="#A855F7"
                          fill="#A855F7"
                          fillOpacity={0.14}
                          strokeWidth={1.6}
                          isAnimationActive={false}
                        />
                      )}
                      <Line
                        yAxisId="left"
                        type="monotone"
                        dataKey="tps"
                        name="Throughput (TPS)"
                        stroke="#06B6D4"
                        strokeWidth={2.2}
                        dot={panel.points.length <= 25}
                        isAnimationActive={false}
                      />
                      <Line
                        yAxisId="right"
                        type="monotone"
                        dataKey="p95Ms"
                        name="P95 Latency (ms)"
                        stroke="#F59E0B"
                        strokeWidth={2.2}
                        dot={panel.points.length <= 25}
                        isAnimationActive={false}
                      />
                      <Line
                        yAxisId="right"
                        type="monotone"
                        dataKey="p50Ms"
                        name="P50 Latency (ms)"
                        stroke="#10B981"
                        strokeWidth={1.6}
                        strokeDasharray="4 3"
                        dot={false}
                        isAnimationActive={false}
                      />
                    </ComposedChart>
                  </ResponsiveContainer>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {footerContent}
    </div>
  );
};

// =========================================================================
// 3. PERCENTILE PROFILE / TAIL-LATENCY CURVE CARD (P10 -> P99.9)
// =========================================================================
export const AppPercentileProfileCard: React.FC<{
  appData: AppPercentileProfileData;
  currentLabel: string;
  scaleMode: 'linear' | 'log';
  compareMode?: ThroughputCompareMode;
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
  scaleMode,
  compareMode = 'overlay',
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
  const isLight = theme === 'light';
  const gridStroke = isLight ? '#E2E8F0' : '#1F2937';
  const tickFill = isLight ? '#475569' : '#9CA3AF';
  const baselines = appData.baselines || [];
  const hasBaselines = baselines.length > 0;
  const isSideBySide = hasBaselines && compareMode === 'side-by-side';

  const mergedData = useMemo(() => {
    return appData.points.map((pt, idx) => {
      const row: Record<string, unknown> = {
        pctLabel: pt.pctLabel,
        current: scaleMode === 'log' ? Math.max(1, pt.ms) : pt.ms,
      };
      baselines.forEach((b, bIdx) => {
        const val = b.points[idx]?.ms ?? 0;
        row[`base_${bIdx}`] = scaleMode === 'log' ? Math.max(1, val) : val;
      });
      return row;
    });
  }, [appData.points, baselines, scaleMode]);

  const panels = useMemo(
    () => [
      {
        key: 'current',
        label: currentLabel,
        isCurrent: true,
        color: '#06B6D4',
        subtitle: `P50 ${Math.round(appData.p50Ms)}ms · P95 ${Math.round(appData.p95Ms)}ms · P99 ${Math.round(appData.p99Ms)}ms`,
        points: appData.points.map((p) => ({ pctLabel: p.pctLabel, ms: scaleMode === 'log' ? Math.max(1, p.ms) : p.ms })),
      },
      ...baselines.map((b, idx) => ({
        key: b.runId,
        label: b.label,
        isCurrent: false,
        color: BASELINE_COLORS[idx % BASELINE_COLORS.length],
        deltaPct: b.p95Ms > 0 ? ((appData.p95Ms - b.p95Ms) / b.p95Ms) * 100 : null,
        subtitle: `P50 ${Math.round(b.p50Ms)}ms · P95 ${Math.round(b.p95Ms)}ms · P99 ${Math.round(b.p99Ms)}ms`,
        points: b.points.map((p) => ({ pctLabel: p.pctLabel, ms: scaleMode === 'log' ? Math.max(1, p.ms) : p.ms })),
      })),
    ],
    [appData, baselines, currentLabel, scaleMode]
  );

  const sharedMaxMs = useMemo(() => {
    let m = 0;
    for (const p of panels) {
      for (const pt of p.points) if (pt.ms > m) m = pt.ms;
    }
    return computeNiceMax(m, 10);
  }, [panels]);

  const handleCopyPng = async () => {
    const res = await copyChartContainerAsPng(
      cardRef.current,
      `${appData.appName} — Percentile Profile (P10–P99.9)`,
      theme
    );
    if (res === 'copied' || res === 'downloaded') {
      setCopyState(res);
      window.setTimeout(() => setCopyState('idle'), 1800);
    }
  };

  return (
    <div ref={cardRef} className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <SlidersHorizontal className="h-4 w-4 text-[#06B6D4]" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
            {customTitle || `${appData.appName} — Percentile Profile (P10 → P99.9)`}
          </h3>
          {scopeBadge && (
            <span className="rounded border border-[#06B6D4]/30 bg-[#06B6D4]/10 px-2 py-0.5 text-[10px] font-medium text-[#22D3EE]">
              {scopeBadge}
            </span>
          )}
          <span className="metric-num rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10px] text-[#9CA3AF]">
            Tail Ratio (P99/P50): <strong className="text-[#F59E0B]">{appData.tailRatio}×</strong>
          </span>
        </div>
        <div className="no-print flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopyPng}
            className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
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

      {/* KPI Strip */}
      <div className="grid grid-cols-3 gap-2 border-b border-[#1F2937]/70 bg-[#0B0F19]/40 px-4 py-2 text-[11px] sm:grid-cols-6">
        {[
          { label: 'P50', value: `${Math.round(appData.p50Ms).toLocaleString()} ms`, tone: 'text-[#22D3EE]' },
          { label: 'P95', value: `${Math.round(appData.p95Ms).toLocaleString()} ms`, tone: 'text-[#F59E0B]' },
          { label: 'P99', value: `${Math.round(appData.p99Ms).toLocaleString()} ms`, tone: 'text-[#EC4899]' },
          { label: 'P99.9', value: `${Math.round(appData.p999Ms).toLocaleString()} ms`, tone: 'text-[#EF4444]' },
          { label: 'Max', value: `${Math.round(appData.maxMs).toLocaleString()} ms`, tone: 'text-[#9CA3AF]' },
          { label: 'P99 / P50', value: `${appData.tailRatio}×`, tone: 'text-[#F9FAFB]' },
        ].map((item) => (
          <div key={item.label} className="min-w-0">
            <div className="text-[9.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              {item.label}
            </div>
            <div className={`metric-num font-semibold ${item.tone}`}>{item.value}</div>
          </div>
        ))}
      </div>

      <div className={isSideBySide ? 'px-2 pb-3 pt-1' : 'p-4'}>
        {isSideBySide ? (
          <div className="flex flex-nowrap overflow-x-auto divide-x divide-[#1F2937] rounded-md border border-[#1F2937]/80 bg-[#0B0F19]/35">
            {panels.map((panel, pIdx) => {
              const showY = pIdx === 0;
              return (
                <div
                  key={panel.key}
                  data-panel-title={panel.label}
                  className={
                    showY
                      ? 'min-w-[300px] flex-[1.15] py-2.5 pl-2 pr-1.5'
                      : 'min-w-[250px] flex-1 py-2.5 px-1.5'
                  }
                >
                  <SideBySidePanelHeader
                    label={panel.label}
                    isCurrent={panel.isCurrent}
                    color={panel.color}
                    subtitle={panel.subtitle}
                    showYAxis={showY}
                    deltaPct={'deltaPct' in panel ? panel.deltaPct : null}
                  />
                  <div className="h-[290px] w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart
                        data={panel.points}
                        margin={{ top: 14, right: 14, left: showY ? 6 : 16, bottom: 16 }}
                      >
                        <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                        <XAxis
                          dataKey="pctLabel"
                          tick={{ fill: tickFill, fontSize: 9.5, fontFamily: 'JetBrains Mono, monospace' }}
                          axisLine={{ stroke: gridStroke }}
                          tickLine={false}
                        />
                        <YAxis
                          scale={scaleMode === 'log' ? 'log' : 'auto'}
                          domain={scaleMode === 'log' ? [1, sharedMaxMs] : [0, sharedMaxMs]}
                          hide={!showY}
                          width={showY ? 56 : 0}
                          tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                          axisLine={showY ? { stroke: gridStroke } : false}
                          tickLine={false}
                          tickFormatter={fmtNumTick}
                        />
                        <Tooltip
                          contentStyle={{
                            backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                            borderColor: isLight ? '#CBD5E1' : '#374151',
                            borderRadius: 8,
                            fontSize: 11,
                          }}
                          formatter={(val: number) => [`${Math.round(Number(val)).toLocaleString()} ms`, panel.label]}
                        />
                        {rtSlaEnabled && slaP95Ms > 0 && (
                          <ReferenceLine y={slaP95Ms} stroke="#EF4444" strokeDasharray="5 3" strokeWidth={1.3} />
                        )}
                        <Line
                          type="monotone"
                          dataKey="ms"
                          name={panel.label}
                          stroke={panel.color}
                          strokeWidth={2.3}
                          dot={{ r: 3 }}
                          isAnimationActive={false}
                        />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="h-[340px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={mergedData} margin={{ top: 14, right: 20, left: 6, bottom: 16 }}>
                <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                <XAxis
                  dataKey="pctLabel"
                  tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                  axisLine={{ stroke: gridStroke }}
                  tickLine={false}
                  label={{
                    value: 'Percentile',
                    position: 'insideBottom',
                    offset: -8,
                    fill: tickFill,
                    fontSize: 10,
                    fontWeight: 600,
                  }}
                />
                <YAxis
                  scale={scaleMode === 'log' ? 'log' : 'auto'}
                  domain={scaleMode === 'log' ? ['auto', 'auto'] : [0, 'auto']}
                  width={58}
                  tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                  axisLine={{ stroke: gridStroke }}
                  tickLine={false}
                  tickFormatter={fmtNumTick}
                  label={{
                    value: `Response Time (ms${scaleMode === 'log' ? ', log' : ''})`,
                    angle: -90,
                    position: 'insideLeft',
                    offset: 8,
                    fill: tickFill,
                    fontSize: 10,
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
                <Legend wrapperStyle={{ fontSize: 11 }} />
                {rtSlaEnabled && slaP95Ms > 0 && (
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
                <Line
                  type="monotone"
                  dataKey="current"
                  name={`Current (${currentLabel})`}
                  stroke="#06B6D4"
                  strokeWidth={2.5}
                  dot={{ r: 3.5 }}
                  isAnimationActive={false}
                />
                {baselines.map((b, bIdx) => (
                  <Line
                    key={b.runId}
                    type="monotone"
                    dataKey={`base_${bIdx}`}
                    name={b.label}
                    stroke={BASELINE_COLORS[bIdx % BASELINE_COLORS.length]}
                    strokeWidth={2}
                    dot={{ r: 3 }}
                    isAnimationActive={false}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
      {footerContent}
    </div>
  );
};

// =========================================================================
// 4. ERRORS & HTTP STATUS OVER TIME CARD
// =========================================================================
export const AppErrorsOverTimeCard: React.FC<{
  appData: AppErrorsOverTimeData;
  currentLabel?: string;
  bucketSecs: number;
  xMode: ThroughputXMode;
  theme: 'dark' | 'light';
  customTitle?: string;
  scopeBadge?: string;
  headerActions?: React.ReactNode;
  footerContent?: React.ReactNode;
}> = ({
  appData,
  currentLabel = 'Current',
  bucketSecs,
  xMode,
  theme,
  customTitle,
  scopeBadge,
  headerActions,
  footerContent,
}) => {
  const cardRef = useRef<HTMLDivElement>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'downloaded'>('idle');
  const isLight = theme === 'light';
  const gridStroke = isLight ? '#E2E8F0' : '#1F2937';
  const tickFill = isLight ? '#475569' : '#9CA3AF';
  const baselines = appData.baselines || [];
  const hasBaselines = baselines.length > 0;

  const panels = useMemo(
    () => [
      {
        key: 'current',
        label: currentLabel,
        isCurrent: true,
        color: '#06B6D4',
        subtitle: `${appData.totalErrors.toLocaleString()} errors (${appData.errorRatePct}%)`,
        data: appData.points.map((pt) => ({
          label: pt.label,
          errorCount: pt.errorCount,
          errorRatePct: pt.errorRatePct,
          ...pt.byStatus,
        })),
      },
      ...baselines.map((b, idx) => ({
        key: b.runId,
        label: b.label,
        isCurrent: false,
        color: BASELINE_COLORS[idx % BASELINE_COLORS.length],
        deltaPct: b.errorRatePct > 0 ? ((appData.errorRatePct - b.errorRatePct) / b.errorRatePct) * 100 : null,
        subtitle: `${b.totalErrors.toLocaleString()} errors (${b.errorRatePct}%)`,
        data: b.points.map((pt) => ({
          label: pt.label,
          errorCount: pt.errorCount,
          errorRatePct: pt.errorRatePct,
          ...pt.byStatus,
        })),
      })),
    ],
    [appData, baselines, currentLabel]
  );

  const { sharedMaxErrCount, sharedMaxErrPct } = useMemo(() => {
    let mCnt = 0;
    let mPct = 0;
    for (const p of panels) {
      for (const row of p.data) {
        if (row.errorCount > mCnt) mCnt = row.errorCount;
        if (row.errorRatePct > mPct) mPct = row.errorRatePct;
      }
    }
    return {
      sharedMaxErrCount: Math.max(1, Math.ceil(mCnt * 1.15)),
      sharedMaxErrPct: Math.max(1, Number((mPct * 1.15).toFixed(2))),
    };
  }, [panels]);

  const handleCopyPng = async () => {
    const res = await copyChartContainerAsPng(
      cardRef.current,
      `${appData.appName} — Errors & HTTP Status Over Time`,
      theme
    );
    if (res === 'copied' || res === 'downloaded') {
      setCopyState(res);
      window.setTimeout(() => setCopyState('idle'), 1800);
    }
  };

  const xAxisTitle =
    xMode === 'clock'
      ? `Clock Time (${fmtBucketLabel(bucketSecs)})`
      : `Elapsed (${fmtBucketLabel(bucketSecs)})`;

  return (
    <div ref={cardRef} className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <AlertTriangle className="h-4 w-4 text-[#EF4444]" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
            {customTitle || `${appData.appName} — Errors & HTTP Status Over Time`}
          </h3>
          {scopeBadge && (
            <span className="rounded border border-[#06B6D4]/30 bg-[#06B6D4]/10 px-2 py-0.5 text-[10px] font-medium text-[#22D3EE]">
              {scopeBadge}
            </span>
          )}
        </div>
        <div className="no-print flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopyPng}
            className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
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

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-2 border-b border-[#1F2937]/70 bg-[#0B0F19]/40 px-4 py-2 text-[11px] sm:grid-cols-5">
        {[
          { label: 'Total Tx', value: appData.totalSamples.toLocaleString(), tone: 'text-[#F9FAFB]' },
          {
            label: 'Total Errors',
            value: appData.totalErrors.toLocaleString(),
            tone: appData.totalErrors > 0 ? 'text-[#EF4444]' : 'text-[#10B981]',
          },
          {
            label: 'Overall Error Rate',
            value: `${appData.errorRatePct}%`,
            tone: appData.errorRatePct > 0 ? 'text-[#F59E0B]' : 'text-[#10B981]',
          },
          { label: 'Peak Bucket Err %', value: `${appData.peakErrRatePct}%`, tone: 'text-[#EF4444]' },
          {
            label: 'Top Error Status',
            value: appData.topStatusCode === 'None' ? 'None' : `HTTP ${appData.topStatusCode}`,
            tone: 'text-[#D1D5DB]',
          },
        ].map((item) => (
          <div key={item.label} className="min-w-0">
            <div className="text-[9.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              {item.label}
            </div>
            <div className={`metric-num font-semibold ${item.tone}`}>{item.value}</div>
          </div>
        ))}
      </div>

      {hasBaselines && (
        <div className="flex flex-wrap items-center gap-3 border-b border-[#1F2937]/70 bg-[#0B0F19]/25 px-4 py-1.5 text-[10.5px] text-[#D1D5DB]">
          {appData.statusSeries.map((ss) => (
            <span key={ss.key} className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: ss.color }} /> {ss.label}
            </span>
          ))}
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#F59E0B]" /> Error Rate (%)
          </span>
          <span className="ml-auto text-[10px] text-[#9CA3AF]">Side-by-Side · Shared Dual Axes</span>
        </div>
      )}

      <div className={hasBaselines ? 'px-2 pb-3 pt-1' : 'p-4'}>
        <div
          className={
            hasBaselines
              ? 'flex flex-nowrap overflow-x-auto divide-x divide-[#1F2937] rounded-md border border-[#1F2937]/80 bg-[#0B0F19]/35'
              : 'w-full'
          }
        >
          {panels.map((panel, pIdx) => {
            const showLeftY = pIdx === 0;
            const showRightY = pIdx === panels.length - 1;
            const xInterval =
              panel.data.length > 24
                ? Math.max(1, Math.floor(panel.data.length / 12))
                : 'preserveStartEnd';
            return (
              <div
                key={panel.key}
                data-panel-title={hasBaselines ? panel.label : undefined}
                className={
                  hasBaselines
                    ? showLeftY || showRightY
                      ? 'min-w-[310px] flex-[1.12] py-2.5 px-1.5'
                      : 'min-w-[260px] flex-1 py-2.5 px-1.5'
                    : 'w-full'
                }
              >
                {hasBaselines && (
                  <SideBySidePanelHeader
                    label={panel.label}
                    isCurrent={panel.isCurrent}
                    color={panel.color}
                    subtitle={panel.subtitle}
                    showYAxis={showLeftY}
                    deltaPct={'deltaPct' in panel ? panel.deltaPct : null}
                  />
                )}
                <div className={hasBaselines ? 'h-[290px] w-full' : 'h-[340px] w-full'}>
                  <ResponsiveContainer width="100%" height="100%">
                    <ComposedChart
                      data={panel.data}
                      margin={{ top: 14, right: showRightY ? 12 : 16, left: showLeftY ? 6 : 16, bottom: 8 }}
                    >
                      <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                      <XAxis
                        dataKey="label"
                        interval={xInterval}
                        height={70}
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
                        yAxisId="left"
                        domain={[0, sharedMaxErrCount]}
                        hide={!showLeftY}
                        width={showLeftY ? 52 : 0}
                        tick={{ fill: '#EF4444', fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                        axisLine={showLeftY ? { stroke: gridStroke } : false}
                        tickLine={false}
                        tickFormatter={fmtNumTick}
                        label={
                          showLeftY
                            ? {
                                value: 'Error Count',
                                angle: -90,
                                position: 'insideLeft',
                                offset: 8,
                                fill: '#EF4444',
                                fontSize: 10,
                                style: { textAnchor: 'middle' },
                              }
                            : undefined
                        }
                      />
                      <YAxis
                        yAxisId="right"
                        orientation="right"
                        domain={[0, sharedMaxErrPct]}
                        hide={!showRightY}
                        width={showRightY ? 52 : 0}
                        tick={{ fill: '#F59E0B', fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                        axisLine={showRightY ? { stroke: gridStroke } : false}
                        tickLine={false}
                        tickFormatter={(v) => `${v}%`}
                        label={
                          showRightY
                            ? {
                                value: 'Error Rate (%)',
                                angle: 90,
                                position: 'insideRight',
                                offset: 8,
                                fill: '#F59E0B',
                                fontSize: 10,
                                style: { textAnchor: 'middle' },
                              }
                            : undefined
                        }
                      />
                      <Tooltip
                        contentStyle={{
                          backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                          borderColor: isLight ? '#CBD5E1' : '#374151',
                          borderRadius: 8,
                          fontSize: 11,
                        }}
                      />
                      {!hasBaselines && <Legend wrapperStyle={{ fontSize: 11 }} />}
                      {appData.statusSeries.length > 0 ? (
                        appData.statusSeries.map((ss) => (
                          <Bar
                            key={ss.key}
                            yAxisId="left"
                            stackId="errs"
                            dataKey={ss.key}
                            name={ss.label}
                            fill={ss.color}
                            isAnimationActive={false}
                          />
                        ))
                      ) : (
                        <Bar
                          yAxisId="left"
                          dataKey="errorCount"
                          name="Error Count"
                          fill="#EF4444"
                          isAnimationActive={false}
                        />
                      )}
                      <Line
                        yAxisId="right"
                        type="monotone"
                        dataKey="errorRatePct"
                        name="Error Rate (%)"
                        stroke="#F59E0B"
                        strokeWidth={2}
                        dot={false}
                        isAnimationActive={false}
                      />
                    </ComposedChart>
                  </ResponsiveContainer>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {footerContent}
    </div>
  );
};

// =========================================================================
// 5. TOP BOTTLENECKS CARD (Pareto / Time-Impact Ranking)
// =========================================================================
export const AppTopBottlenecksCard: React.FC<{
  appData: AppTopBottlenecksData;
  currentLabel?: string;
  rankBy: BottleneckRankBy;
  theme: 'dark' | 'light';
  customTitle?: string;
  scopeBadge?: string;
  headerActions?: React.ReactNode;
  footerContent?: React.ReactNode;
}> = ({
  appData,
  currentLabel = 'Current',
  rankBy,
  theme,
  customTitle,
  scopeBadge,
  headerActions,
  footerContent,
}) => {
  const cardRef = useRef<HTMLDivElement>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'downloaded'>('idle');
  const isLight = theme === 'light';
  const gridStroke = isLight ? '#E2E8F0' : '#1F2937';
  const tickFill = isLight ? '#475569' : '#9CA3AF';
  const baselines = appData.baselines || [];
  const hasBaselines = baselines.length > 0;

  const metricKey =
    rankBy === 'p95' ? 'p95Ms' : rankBy === 'errors' ? 'errorCount' : 'timeSharePct';
  const metricLabel =
    rankBy === 'p95'
      ? 'P95 Latency (ms)'
      : rankBy === 'errors'
      ? 'Error Count'
      : 'Total Time Share (%)';
  const barColor =
    rankBy === 'p95' ? '#F59E0B' : rankBy === 'errors' ? '#EF4444' : '#06B6D4';

  const panels = useMemo(
    () => [
      {
        key: 'current',
        label: currentLabel,
        isCurrent: true,
        color: '#06B6D4',
        subtitle: `Top 3 = ${appData.top3SharePct}% · Top 5 = ${appData.top5SharePct}% of total time`,
        items: appData.items || [],
      },
      ...baselines.map((b, idx) => ({
        key: b.runId,
        label: b.label,
        isCurrent: false,
        color: BASELINE_COLORS[idx % BASELINE_COLORS.length],
        deltaPct:
          b.totalTimeSec > 0 ? ((appData.totalTimeSec - b.totalTimeSec) / b.totalTimeSec) * 100 : null,
        subtitle: `Top 3 = ${b.top3SharePct}% · Top 5 = ${b.top5SharePct}% of total time`,
        items: b.items || [],
      })),
    ],
    [appData, baselines, currentLabel]
  );

  const sharedMax = useMemo(() => {
    let m = 0;
    for (const p of panels) {
      for (const it of p.items) {
        const v = Number(it[metricKey] ?? 0);
        if (v > m) m = v;
      }
    }
    return computeNiceMax(m, rankBy === 'time-impact' ? 10 : 1);
  }, [panels, metricKey, rankBy]);

  const maxRows = panels.reduce((m, p) => Math.max(m, p.items.length), 0);
  const chartHeight = Math.max(280, Math.min(640, maxRows * 30 + 60));

  const handleCopyPng = async () => {
    const res = await copyChartContainerAsPng(
      cardRef.current,
      `${appData.appName} — Top Bottlenecks (${metricLabel})`,
      theme
    );
    if (res === 'copied' || res === 'downloaded') {
      setCopyState(res);
      window.setTimeout(() => setCopyState('idle'), 1800);
    }
  };

  return (
    <div ref={cardRef} className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Flame className="h-4 w-4 text-[#F59E0B]" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
            {customTitle || `${appData.appName} — Top Bottlenecks (${metricLabel})`}
          </h3>
          {scopeBadge && (
            <span className="rounded border border-[#06B6D4]/30 bg-[#06B6D4]/10 px-2 py-0.5 text-[10px] font-medium text-[#22D3EE]">
              {scopeBadge}
            </span>
          )}
        </div>
        <div className="no-print flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopyPng}
            className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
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

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-2 border-b border-[#1F2937]/70 bg-[#0B0F19]/40 px-4 py-2 text-[11px] sm:grid-cols-5">
        {[
          { label: 'Total Tx', value: appData.totalSamples.toLocaleString(), tone: 'text-[#F9FAFB]' },
          { label: 'Total Time Sum', value: `${appData.totalTimeSec.toLocaleString()} s`, tone: 'text-[#22D3EE]' },
          { label: 'Top 3 Share', value: `${appData.top3SharePct}%`, tone: 'text-[#F59E0B]' },
          { label: 'Top 5 Share', value: `${appData.top5SharePct}%`, tone: 'text-[#EC4899]' },
          { label: '#1 Bottleneck', value: appData.topEndpoint, tone: 'text-[#D1D5DB]' },
        ].map((item) => (
          <div key={item.label} className="min-w-0">
            <div className="text-[9.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              {item.label}
            </div>
            <div className={`metric-num truncate font-semibold ${item.tone}`} title={item.value}>
              {item.value}
            </div>
          </div>
        ))}
      </div>

      <div className={hasBaselines ? 'px-2 pb-3 pt-1' : 'p-4'}>
        <div
          className={
            hasBaselines
              ? 'flex flex-nowrap overflow-x-auto divide-x divide-[#1F2937] rounded-md border border-[#1F2937]/80 bg-[#0B0F19]/35'
              : 'w-full'
          }
        >
          {panels.map((panel) => (
            <div
              key={panel.key}
              data-panel-title={hasBaselines ? panel.label : undefined}
              className={hasBaselines ? 'min-w-[330px] flex-1 py-2.5 px-2' : 'w-full'}
            >
              {hasBaselines && (
                <SideBySidePanelHeader
                  label={panel.label}
                  isCurrent={panel.isCurrent}
                  color={panel.color}
                  subtitle={panel.subtitle}
                  showYAxis={false}
                  deltaPct={'deltaPct' in panel ? panel.deltaPct : null}
                />
              )}
              <div style={{ height: chartHeight }} className="w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={panel.items}
                    layout="vertical"
                    margin={{ top: 8, right: 20, left: 10, bottom: 16 }}
                  >
                    <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" horizontal={false} />
                    <XAxis
                      type="number"
                      domain={[0, sharedMax]}
                      tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                      axisLine={{ stroke: gridStroke }}
                      tickLine={false}
                      tickFormatter={(v) =>
                        rankBy === 'time-impact' ? `${v}%` : fmtNumTick(Number(v))
                      }
                      label={{
                        value: metricLabel,
                        position: 'insideBottom',
                        offset: -8,
                        fill: tickFill,
                        fontSize: 10,
                      }}
                    />
                    <YAxis
                      type="category"
                      dataKey="label"
                      width={hasBaselines ? 155 : 220}
                      tick={{ fill: tickFill, fontSize: 9.5 }}
                      axisLine={{ stroke: gridStroke }}
                      tickLine={false}
                      tickFormatter={(v: string) =>
                        v.length > (hasBaselines ? 22 : 34)
                          ? `${v.slice(0, hasBaselines ? 20 : 32)}…`
                          : v
                      }
                    />
                    <Tooltip
                      cursor={{ fill: isLight ? 'rgba(15,23,42,0.05)' : 'rgba(255,255,255,0.05)' }}
                      content={({ active, payload }) => {
                        if (!active || !payload || payload.length === 0) return null;
                        const it = payload[0].payload as BottleneckTxItem;
                        if (!it) return null;
                        return (
                          <div
                            className="rounded-md border px-3 py-2 text-xs shadow-lg max-w-[280px]"
                            style={{
                              backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                              borderColor: isLight ? '#CBD5E1' : '#374151',
                              color: isLight ? '#0F172A' : '#F9FAFB',
                            }}
                          >
                            <div className="font-semibold text-[#06B6D4] break-words">{it.label}</div>
                            <div className="mt-1 space-y-0.5 text-[11px]">
                              <div className="flex justify-between gap-4">
                                <span className="opacity-75">Time Share / Cumulative:</span>
                                <strong className="metric-num">
                                  {it.timeSharePct}% ({it.cumSharePct}% cum.)
                                </strong>
                              </div>
                              <div className="flex justify-between gap-4">
                                <span className="opacity-75">Count / Avg / P95:</span>
                                <strong className="metric-num">
                                  {it.count.toLocaleString()} · {Math.round(it.avgMs)}ms · {Math.round(it.p95Ms)}ms
                                </strong>
                              </div>
                              <div className="flex justify-between gap-4">
                                <span className="opacity-75">Total Time / Errors:</span>
                                <strong className="metric-num">
                                  {it.totalTimeSec.toLocaleString()}s · {it.errorCount.toLocaleString()} err
                                </strong>
                              </div>
                            </div>
                          </div>
                        );
                      }}
                    />
                    <Bar
                      dataKey={metricKey}
                      name={metricLabel}
                      fill={hasBaselines ? panel.color : barColor}
                      radius={[0, 3, 3, 0]}
                      isAnimationActive={false}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          ))}
        </div>
      </div>
      {footerContent}
    </div>
  );
};

// =========================================================================
// 6. NETWORK THROUGHPUT & PAYLOAD SIZE OVER TIME CARD
// =========================================================================
export const AppNetworkPayloadCard: React.FC<{
  appData: AppNetworkPayloadData;
  currentLabel?: string;
  bucketSecs: number;
  xMode: ThroughputXMode;
  netUnitMode?: NetworkUnitMode;
  netMark?: 'area' | 'line';
  theme: 'dark' | 'light';
  customTitle?: string;
  scopeBadge?: string;
  headerActions?: React.ReactNode;
  footerContent?: React.ReactNode;
}> = ({
  appData,
  currentLabel = 'Current',
  bucketSecs,
  xMode,
  netUnitMode = 'kbps',
  netMark = 'area',
  theme,
  customTitle,
  scopeBadge,
  headerActions,
  footerContent,
}) => {
  const cardRef = useRef<HTMLDivElement>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'downloaded'>('idle');
  const isLight = theme === 'light';
  const gridStroke = isLight ? '#E2E8F0' : '#1F2937';
  const tickFill = isLight ? '#475569' : '#9CA3AF';
  const baselines = appData.baselines || [];
  const hasBaselines = baselines.length > 0;

  const rxKey =
    netUnitMode === 'mbps'
      ? 'rxMbPerSec'
      : netUnitMode === 'kb_per_tx'
      ? 'avgRxKbPerTx'
      : 'rxKbPerSec';
  const txKey =
    netUnitMode === 'mbps'
      ? 'txMbPerSec'
      : netUnitMode === 'kb_per_tx'
      ? 'avgTxKbPerTx'
      : 'txKbPerSec';
  const unitLabel =
    netUnitMode === 'mbps' ? 'MB/s' : netUnitMode === 'kb_per_tx' ? 'KB / tx' : 'KB/s';

  const panels = useMemo(
    () => [
      {
        key: 'current',
        label: currentLabel,
        isCurrent: true,
        color: '#06B6D4',
        subtitle: `Rx ${appData.totalRxMb} MB · Tx ${appData.totalTxMb} MB · Avg ${appData.avgRxKbPerSec} KB/s`,
        points: appData.points || [],
      },
      ...baselines.map((b, idx) => ({
        key: b.runId,
        label: b.label,
        isCurrent: false,
        color: BASELINE_COLORS[idx % BASELINE_COLORS.length],
        deltaPct:
          b.avgRxKbPerSec > 0
            ? ((appData.avgRxKbPerSec - b.avgRxKbPerSec) / b.avgRxKbPerSec) * 100
            : null,
        subtitle: `Rx ${b.totalRxMb} MB · Tx ${b.totalTxMb} MB · Avg ${b.avgRxKbPerSec} KB/s`,
        points: b.points || [],
      })),
    ],
    [appData, baselines, currentLabel]
  );

  const sharedYMax = useMemo(() => {
    let m = 0;
    for (const p of panels) {
      for (const pt of p.points) {
        const rv = Number(pt[rxKey] ?? 0);
        const tv = Number(pt[txKey] ?? 0);
        if (rv > m) m = rv;
        if (tv > m) m = tv;
      }
    }
    return computeNiceMax(m, netUnitMode === 'mbps' ? 0.5 : 1);
  }, [panels, rxKey, txKey, netUnitMode]);

  const handleCopyPng = async () => {
    const res = await copyChartContainerAsPng(
      cardRef.current,
      `${appData.appName} — Network & Payload (${unitLabel})`,
      theme
    );
    if (res === 'copied' || res === 'downloaded') {
      setCopyState(res);
      window.setTimeout(() => setCopyState('idle'), 1800);
    }
  };

  const xAxisTitle =
    xMode === 'clock'
      ? `Clock Time (${fmtBucketLabel(bucketSecs)})`
      : `Elapsed (${fmtBucketLabel(bucketSecs)})`;

  return (
    <div ref={cardRef} className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Network className="h-4 w-4 text-[#06B6D4]" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
            {customTitle || `${appData.appName} — Network & Payload (${unitLabel})`}
          </h3>
          {scopeBadge && (
            <span className="rounded border border-[#06B6D4]/30 bg-[#06B6D4]/10 px-2 py-0.5 text-[10px] font-medium text-[#22D3EE]">
              {scopeBadge}
            </span>
          )}
        </div>
        <div className="no-print flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopyPng}
            className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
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

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-2 border-b border-[#1F2937]/70 bg-[#0B0F19]/40 px-4 py-2 text-[11px] sm:grid-cols-5">
        {[
          { label: 'Total Received', value: `${appData.totalRxMb.toLocaleString()} MB`, tone: 'text-[#06B6D4]' },
          { label: 'Total Sent', value: `${appData.totalTxMb.toLocaleString()} MB`, tone: 'text-[#A855F7]' },
          { label: 'Avg Bandwidth (Rx)', value: `${appData.avgRxKbPerSec.toLocaleString()} KB/s`, tone: 'text-[#22D3EE]' },
          { label: 'Peak Bandwidth (Rx)', value: `${appData.peakRxKbPerSec.toLocaleString()} KB/s`, tone: 'text-[#F59E0B]' },
          { label: 'Avg Payload (Rx / Tx)', value: `${appData.avgRxKbPerTx} / ${appData.avgTxKbPerTx} KB`, tone: 'text-[#10B981]' },
        ].map((item) => (
          <div key={item.label} className="min-w-0">
            <div className="text-[9.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              {item.label}
            </div>
            <div className={`metric-num font-semibold ${item.tone}`}>{item.value}</div>
          </div>
        ))}
      </div>
      {appData.totalRxMb === 0 && appData.totalTxMb === 0 && (
        <div className="border-b border-[#F59E0B]/25 bg-[#F59E0B]/5 px-4 py-1.5 text-[11px] text-[#FCD34D]">
          Network byte telemetry (<code className="text-[#FDE68A]">bytes</code> / <code className="text-[#FDE68A]">sentBytes</code>) was not recorded in this source result file.
        </div>
      )}

      {hasBaselines && (
        <div className="flex flex-wrap items-center gap-4 border-b border-[#1F2937]/70 bg-[#0B0F19]/25 px-4 py-1.5 text-[10.5px] text-[#D1D5DB]">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#06B6D4]" /> Received ({unitLabel})
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#A855F7]" /> Sent ({unitLabel})
          </span>
          <span className="ml-auto text-[10px] text-[#9CA3AF]">Side-by-Side · Shared Scale</span>
        </div>
      )}

      <div className={hasBaselines ? 'px-2 pb-3 pt-1' : 'p-4'}>
        <div
          className={
            hasBaselines
              ? 'flex flex-nowrap overflow-x-auto divide-x divide-[#1F2937] rounded-md border border-[#1F2937]/80 bg-[#0B0F19]/35'
              : 'w-full'
          }
        >
          {panels.map((panel, pIdx) => {
            const showY = pIdx === 0;
            const xInterval =
              panel.points.length > 24
                ? Math.max(1, Math.floor(panel.points.length / 12))
                : 'preserveStartEnd';
            const margin = { top: 12, right: 14, left: showY ? 6 : 16, bottom: 8 };
            const commonX = (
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
            );
            const commonY = (
              <YAxis
                domain={[0, sharedYMax]}
                hide={!showY}
                width={showY ? 56 : 0}
                tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                axisLine={showY ? { stroke: gridStroke } : false}
                tickLine={false}
                tickFormatter={fmtNumTick}
                label={
                  showY
                    ? {
                        value: unitLabel,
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
            const commonTip = (
              <Tooltip
                contentStyle={{
                  backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                  borderColor: isLight ? '#CBD5E1' : '#374151',
                  borderRadius: 8,
                  fontSize: 11,
                }}
                formatter={(val: number, name: string) => [`${val} ${unitLabel}`, name]}
              />
            );

            return (
              <div
                key={panel.key}
                data-panel-title={hasBaselines ? panel.label : undefined}
                className={
                  hasBaselines
                    ? showY
                      ? 'min-w-[310px] flex-[1.15] py-2.5 pl-2 pr-1.5'
                      : 'min-w-[260px] flex-1 py-2.5 px-1.5'
                    : 'w-full'
                }
              >
                {hasBaselines && (
                  <SideBySidePanelHeader
                    label={panel.label}
                    isCurrent={panel.isCurrent}
                    color={panel.color}
                    subtitle={panel.subtitle}
                    showYAxis={showY}
                    deltaPct={'deltaPct' in panel ? panel.deltaPct : null}
                  />
                )}
                <div className={hasBaselines ? 'h-[290px] w-full' : 'h-[340px] w-full'}>
                  <ResponsiveContainer width="100%" height="100%">
                    {netMark === 'line' ? (
                      <LineChart data={panel.points} margin={margin}>
                        <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                        {commonX}
                        {commonY}
                        {commonTip}
                        {!hasBaselines && <Legend wrapperStyle={{ fontSize: 11 }} />}
                        <Line type="monotone" dataKey={rxKey} name="Received" stroke="#06B6D4" strokeWidth={2.2} dot={false} isAnimationActive={false} />
                        <Line type="monotone" dataKey={txKey} name="Sent" stroke="#A855F7" strokeWidth={1.9} dot={false} isAnimationActive={false} />
                      </LineChart>
                    ) : (
                      <AreaChart data={panel.points} margin={margin}>
                        <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                        {commonX}
                        {commonY}
                        {commonTip}
                        {!hasBaselines && <Legend wrapperStyle={{ fontSize: 11 }} />}
                        <Area type="monotone" dataKey={rxKey} name="Received" stroke="#06B6D4" fill="#06B6D4" fillOpacity={0.22} strokeWidth={2} isAnimationActive={false} />
                        <Area type="monotone" dataKey={txKey} name="Sent" stroke="#A855F7" fill="#A855F7" fillOpacity={0.22} strokeWidth={1.8} isAnimationActive={false} />
                      </AreaChart>
                    )}
                  </ResponsiveContainer>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {footerContent}
    </div>
  );
};

// =========================================================================
// UNIFIED LIVE WORKBENCH FOR THE 6 ADVANCED DIAGNOSTIC TABS
// =========================================================================
interface AdvancedDiagnosticTabProps {
  kind: AdvancedDiagnosticKind;
  run: PerformanceTestRun;
  baselineRuns: PerformanceTestRun[];
  theme: 'dark' | 'light';
  localAppFilter: MultiFilterState;
  localScenarioFilter: MultiFilterState;
  localEndpointFilter: MultiFilterState;
  localScopeLabel: string;
  onChartSaved: (chart: SavedDiagnosticChart, showInReport: boolean) => void;
}

export const AdvancedDiagnosticTab: React.FC<AdvancedDiagnosticTabProps> = ({
  kind,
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
  const [xMode, setXMode] = useState<ThroughputXMode>('elapsed');
  const [viewMode, setViewMode] = useState<'over-time' | 'by-transaction'>('over-time');
  const [xAxisMode, setXAxisMode] = useState<'vus' | 'time'>('vus');
  const [scaleMode, setScaleMode] = useState<'linear' | 'log'>('linear');
  const [compareMode, setCompareMode] = useState<ThroughputCompareMode>('side-by-side');
  const [rankBy, setRankBy] = useState<BottleneckRankBy>('time-impact');
  const [topN, setTopN] = useState<number>(15);
  const [netUnitMode, setNetUnitMode] = useState<NetworkUnitMode>('kbps');
  const [netMark, setNetMark] = useState<'area' | 'line'>('area');
  const [selectedApp, setSelectedApp] = useState<string>('ALL');
  const [customTitle, setCustomTitle] = useState<string>('');
  const [savingChart, setSavingChart] = useState<boolean>(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [payload, setPayload] = useState<any>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedApp('ALL');
    setCustomTitle('');
  }, [run.id, kind]);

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
      setError('This diagnostic chart requires a DuckDB Vault run.');
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    const load = async () => {
      setLoading(true);
      setPayload(null);
      setError(null);
      try {
        const params = new URLSearchParams();
        params.set('bucketSecs', String(bucketSecs));
        params.set('xMode', xMode);
        params.set('viewMode', viewMode);
        params.set('xAxisMode', xAxisMode);
        params.set('rankBy', rankBy);
        params.set('topN', String(topN));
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
          `/api/runs/${encodeURIComponent(run.id)}/diagnostics/${encodeURIComponent(kind)}?${params.toString()}`,
          { signal: controller.signal }
        );
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        setPayload(data);
      } catch (err: unknown) {
        if (cancelled) return;
        if ((err as { name?: string })?.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Failed to load diagnostic chart.');
        setPayload(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    load();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [run.id, run.source, kind, baselineIdsKey, bucketSecs, xMode, viewMode, xAxisMode, rankBy, topN, filterSig]);

  const isMatchingPayload = Boolean(payload && payload.kind === kind);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const allApps: any[] = isMatchingPayload ? payload?.apps || [] : [];
  const appNames: string[] = useMemo(() => allApps.map((a) => String(a.appName)), [allApps]);
  const visibleApps = useMemo(() => {
    if (selectedApp === 'ALL') return allApps;
    return allApps.filter((a) => a.appName === selectedApp);
  }, [allApps, selectedApp]);

  const anyBaselinesLoaded =
    baselineRuns.length > 0 || allApps.some((a) => (a.baselines?.length ?? 0) > 0);

  const kindLabel =
    kind === 'latency-breakdown'
      ? 'Latency Breakdown'
      : kind === 'scalability'
      ? 'Scalability (Knee of the Curve)'
      : kind === 'percentiles'
      ? 'Percentile Profile (P10–P99.9)'
      : kind === 'top-bottlenecks'
      ? 'Top Bottlenecks (Pareto)'
      : kind === 'network-payload'
      ? 'Network & Payload Over Time'
      : 'Errors & HTTP Status Over Time';

  const suggestedTitle = useMemo(() => {
    const scopePart =
      selectedApp !== 'ALL'
        ? selectedApp
        : visibleApps.length === 1
        ? visibleApps[0].appName
        : localScopeLabel;
    return `${scopePart} — ${kindLabel}`;
  }, [selectedApp, visibleApps, localScopeLabel, kindLabel]);

  const handleSave = async () => {
    if (!payload || visibleApps.length === 0) return;
    setSavingChart(true);
    setSavedNotice(null);
    try {
      const titleToSave = customTitle.trim() || suggestedTitle;
      const res = await fetch('/api/diagnostic-charts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runId: run.id,
          chartType: kind,
          title: titleToSave,
          scopeLabel: localScopeLabel,
          config: {
            bucketSecs,
            xMode,
            viewMode,
            xAxisMode,
            scaleMode,
            compareMode,
            rankBy,
            topN,
            netUnitMode,
            netMark,
            baselineRunIds: payload.baselineRunIds || [],
            selectedApp,
          },
          data: { ...payload, apps: visibleApps },
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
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
          {kind === 'latency-breakdown' && (
            <div className="flex items-center gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                View:
              </span>
              {(
                [
                  { id: 'over-time', label: 'Over Time (Area)' },
                  { id: 'by-transaction', label: 'By Transaction (Bar)' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setViewMode(opt.id)}
                  className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                    viewMode === opt.id
                      ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                      : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          {kind === 'scalability' && (
            <div className="flex items-center gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                X-Axis:
              </span>
              {(
                [
                  { id: 'vus', label: 'Active VUs (Knee Curve)' },
                  { id: 'time', label: 'Elapsed Time' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setXAxisMode(opt.id)}
                  className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                    xAxisMode === opt.id
                      ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                      : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          {kind === 'percentiles' && (
            <>
              <div className="flex items-center gap-1.5">
                <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  Y-Scale:
                </span>
                {(
                  [
                    { id: 'linear', label: 'Linear' },
                    { id: 'log', label: 'Logarithmic' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setScaleMode(opt.id)}
                    className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                      scaleMode === opt.id
                        ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                        : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              {anyBaselinesLoaded && (
                <div className="flex items-center gap-1.5">
                  <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                    Compare:
                  </span>
                  <button
                    type="button"
                    onClick={() => setCompareMode('overlay')}
                    className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium ${
                      compareMode === 'overlay'
                        ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                        : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                    }`}
                  >
                    <Layers className="h-3 w-3" />
                    Overlay
                  </button>
                  <button
                    type="button"
                    onClick={() => setCompareMode('side-by-side')}
                    className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium ${
                      compareMode === 'side-by-side'
                        ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                        : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                    }`}
                  >
                    <Columns2 className="h-3 w-3" />
                    Side-by-Side
                  </button>
                </div>
              )}
            </>
          )}

          {kind === 'top-bottlenecks' && (
            <>
              <div className="flex items-center gap-1.5">
                <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  Rank By:
                </span>
                {(
                  [
                    { id: 'time-impact', label: 'Total Time Share (%)' },
                    { id: 'p95', label: 'P95 Latency' },
                    { id: 'errors', label: 'Error Count' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setRankBy(opt.id)}
                    className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                      rankBy === opt.id
                        ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                        : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  Top:
                </span>
                {[10, 15, 25].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setTopN(n)}
                    className={`metric-num rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                      topN === n
                        ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                        : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                    }`}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </>
          )}

          {kind === 'network-payload' && (
            <>
              <div className="flex items-center gap-1.5">
                <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  Metric:
                </span>
                {(
                  [
                    { id: 'kbps', label: 'KB/s' },
                    { id: 'mbps', label: 'MB/s' },
                    { id: 'kb_per_tx', label: 'Avg KB/tx' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setNetUnitMode(opt.id)}
                    className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                      netUnitMode === opt.id
                        ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                        : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  Mark:
                </span>
                {(
                  [
                    { id: 'area', label: 'Area' },
                    { id: 'line', label: 'Line' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setNetMark(opt.id)}
                    className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                      netMark === opt.id
                        ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                        : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </>
          )}

          {(kind === 'errors-over-time' ||
            kind === 'scalability' ||
            kind === 'network-payload' ||
            (kind === 'latency-breakdown' && viewMode === 'over-time')) && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                Interval:
              </span>
              {BUCKET_PRESETS.map((p) => (
                <button
                  key={p.secs}
                  type="button"
                  onClick={() => setBucketSecs(p.secs)}
                  className={`metric-num rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                    bucketSecs === p.secs
                      ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                      : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          )}

          {(kind === 'errors-over-time' ||
            kind === 'network-payload' ||
            (kind === 'latency-breakdown' && viewMode === 'over-time')) && (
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
                      : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                  }`}
                >
                  {opt.id === 'clock' && <Clock className="h-3 w-3" />}
                  {opt.label}
                </button>
              ))}
            </div>
          )}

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

        {/* Save Bar */}
        <div className="flex flex-wrap items-center gap-2 border-t border-[#1F2937]/80 pt-3">
          <input
            type="text"
            value={customTitle}
            onChange={(e) => setCustomTitle(e.target.value)}
            placeholder={suggestedTitle}
            className="min-w-[260px] flex-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1.5 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
          />
          <button
            type="button"
            disabled={savingChart || loading || visibleApps.length === 0}
            onClick={handleSave}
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

      {/* Cards */}
      {loading || (!error && !isMatchingPayload) ? (
        <div className="flex items-center justify-center gap-2 rounded-lg border border-[#1F2937] bg-[#111827] py-16 text-xs text-[#9CA3AF]">
          <Loader2 className="h-4 w-4 animate-spin text-[#06B6D4]" />
          Computing {kindLabel} from DuckDB...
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
          {kind === 'latency-breakdown' &&
            (visibleApps as DiagnosticLatencyBreakdownPayload['apps']).map((appData) => (
              <AppLatencyBreakdownCard
                key={appData.appName}
                appData={appData}
                currentLabel={currentLabel}
                viewMode={payload?.viewMode || viewMode}
                bucketSecs={payload?.bucketSecs || bucketSecs}
                xMode={payload?.xMode || xMode}
                theme={theme}
                scopeBadge={localScopeLabel !== 'All Applications' ? localScopeLabel : undefined}
              />
            ))}
          {kind === 'scalability' &&
            (visibleApps as DiagnosticScalabilityPayload['apps']).map((appData) => (
              <AppScalabilityCard
                key={appData.appName}
                appData={appData}
                currentLabel={currentLabel}
                xAxisMode={payload?.xAxisMode || xAxisMode}
                bucketSecs={payload?.bucketSecs || bucketSecs}
                slaP95Ms={run.sla.p95Ms}
                rtSlaEnabled={rtSlaEnabled}
                theme={theme}
                scopeBadge={localScopeLabel !== 'All Applications' ? localScopeLabel : undefined}
              />
            ))}
          {kind === 'percentiles' &&
            (visibleApps as DiagnosticPercentilesPayload['apps']).map((appData) => (
              <AppPercentileProfileCard
                key={appData.appName}
                appData={appData}
                currentLabel={currentLabel}
                scaleMode={scaleMode}
                compareMode={compareMode}
                slaP95Ms={run.sla.p95Ms}
                rtSlaEnabled={rtSlaEnabled}
                theme={theme}
                scopeBadge={localScopeLabel !== 'All Applications' ? localScopeLabel : undefined}
              />
            ))}
          {kind === 'errors-over-time' &&
            (visibleApps as DiagnosticErrorsOverTimePayload['apps']).map((appData) => (
              <AppErrorsOverTimeCard
                key={appData.appName}
                appData={appData}
                currentLabel={currentLabel}
                bucketSecs={payload?.bucketSecs || bucketSecs}
                xMode={payload?.xMode || xMode}
                theme={theme}
                scopeBadge={localScopeLabel !== 'All Applications' ? localScopeLabel : undefined}
              />
            ))}
          {kind === 'top-bottlenecks' &&
            (visibleApps as DiagnosticTopBottlenecksPayload['apps']).map((appData) => (
              <AppTopBottlenecksCard
                key={appData.appName}
                appData={appData}
                currentLabel={currentLabel}
                rankBy={payload?.rankBy || rankBy}
                theme={theme}
                scopeBadge={localScopeLabel !== 'All Applications' ? localScopeLabel : undefined}
              />
            ))}
          {kind === 'network-payload' &&
            (visibleApps as DiagnosticNetworkPayloadPayload['apps']).map((appData) => (
              <AppNetworkPayloadCard
                key={appData.appName}
                appData={appData}
                currentLabel={currentLabel}
                bucketSecs={payload?.bucketSecs || bucketSecs}
                xMode={payload?.xMode || xMode}
                netUnitMode={netUnitMode}
                netMark={netMark}
                theme={theme}
                scopeBadge={localScopeLabel !== 'All Applications' ? localScopeLabel : undefined}
              />
            ))}
        </div>
      )}
    </div>
  );
};
