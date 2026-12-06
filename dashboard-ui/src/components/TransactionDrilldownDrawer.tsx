/**
 * Unified Entity Drilldown Drawer (`dashboard-ui/src/components/TransactionDrilldownDrawer.tsx`)
 *
 * Slide-over inspection drawer for Applications, Scenarios, and Transactions.
 * Queries `/api/runs/:runId/timeseries` for isolated P95/Avg/TPS timelines with
 * multi-baseline overlays, displays entity KPIs, clickable child breakdowns
 * (App -> Scenario -> Transaction with Back navigation), and related sub-sampler errors.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Boxes,
  Camera,
  Check,
  CheckCircle2,
  Flame,
  Layers,
  Loader2,
  TrendingDown,
  TrendingUp,
  X,
  XCircle,
} from 'lucide-react';
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  AppHealthMetric,
  EndpointMetric,
  PerformanceTestRun,
  ScenarioMetric,
  TelemetryPoint,
} from '../types/performance';
import { copyChartContainerAsPng } from '../utils/chartExport';

export type DrilldownTarget =
  | { kind: 'endpoint'; endpoint: EndpointMetric }
  | { kind: 'scenario'; scenario: ScenarioMetric }
  | { kind: 'app'; app: AppHealthMetric };

interface TransactionDrilldownDrawerProps {
  target?: DrilldownTarget | null;
  endpoint?: EndpointMetric | null;
  run: PerformanceTestRun;
  baselineRuns: PerformanceTestRun[];
  rawErrorDetails?: PerformanceTestRun['errorDetails'];
  theme: 'dark' | 'light';
  onClose: () => void;
  onNavigateTarget?: (next: DrilldownTarget) => void;
  onBack?: () => void;
  canGoBack?: boolean;
  onScopeApp?: (appName: string) => void;
  offlineMode?: boolean;
}

const BASELINE_COLORS = ['#A855F7', '#EC4899', '#14B8A6', '#94A3B8'];

function shortRunCode(r: PerformanceTestRun): string {
  const m = r.name.match(/#([^\s]+)$/);
  return m ? `#${m[1]}` : `#${r.id.replace(/^vault-[a-z0-9_]+-/i, '')}`;
}

export const TransactionDrilldownDrawer: React.FC<TransactionDrilldownDrawerProps> = ({
  target,
  endpoint: legacyEndpoint,
  run,
  baselineRuns,
  rawErrorDetails,
  theme,
  onClose,
  onNavigateTarget,
  onBack,
  canGoBack = false,
  onScopeApp,
  offlineMode = false,
}) => {
  const activeTarget: DrilldownTarget | null = useMemo(() => {
    if (target) return target;
    if (legacyEndpoint) return { kind: 'endpoint', endpoint: legacyEndpoint };
    return null;
  }, [target, legacyEndpoint]);

  const [series, setSeries] = useState<TelemetryPoint[]>([]);
  const [baseSeriesMap, setBaseSeriesMap] = useState<Record<string, TelemetryPoint[]>>({});
  const [loading, setLoading] = useState(false);
  const [copiedPng, setCopiedPng] = useState(false);
  const chartRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!activeTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTarget, onClose]);

  useEffect(() => {
    if (!activeTarget || offlineMode) {
      setSeries([]);
      setBaseSeriesMap({});
      setLoading(false);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    const buildQuery = () => {
      const params = new URLSearchParams();
      if (activeTarget.kind === 'endpoint') {
        const ep = activeTarget.endpoint;
        params.set('endpointMode', 'include');
        params.set('endpoints', JSON.stringify([ep.endpoint]));
        if (ep.scenario) {
          params.set('scenarioMode', 'include');
          params.set('scenarios', JSON.stringify([ep.scenario]));
        }
        if (ep.appName) {
          params.set('appMode', 'include');
          params.set('apps', JSON.stringify([ep.appName]));
        }
      } else if (activeTarget.kind === 'scenario') {
        const sc = activeTarget.scenario;
        params.set('scenarioMode', 'include');
        params.set('scenarios', JSON.stringify([sc.scenario]));
        if (sc.appName) {
          params.set('appMode', 'include');
          params.set('apps', JSON.stringify([sc.appName]));
        }
      } else {
        params.set('appMode', 'include');
        params.set('apps', JSON.stringify([activeTarget.app.appName]));
      }
      return params.toString();
    };

    const fetchSeries = async (targetRun: PerformanceTestRun, qs: string): Promise<TelemetryPoint[]> => {
      if (targetRun.source !== 'duckdb-vault') return [];
      try {
        const res = await fetch(
          `/api/runs/${encodeURIComponent(targetRun.id)}/timeseries?${qs}`,
          { signal: controller.signal }
        );
        if (!res.ok) return [];
        const data = await res.json();
        return Array.isArray(data.timeSeries) ? data.timeSeries : [];
      } catch {
        return [];
      }
    };

    const load = async () => {
      setLoading(true);
      const qs = buildQuery();
      const [curTs, ...baseResults] = await Promise.all([
        fetchSeries(run, qs),
        ...baselineRuns.map((b) => fetchSeries(b, qs)),
      ]);
      if (cancelled) return;
      setSeries(curTs);
      const nextMap: Record<string, TelemetryPoint[]> = {};
      baselineRuns.forEach((b, idx) => {
        if (baseResults[idx]?.length) nextMap[b.id] = baseResults[idx];
      });
      setBaseSeriesMap(nextMap);
      setLoading(false);
    };

    load();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeTarget, run, baselineRuns, offlineMode]);

  const chartData = useMemo(() => {
    return series.map((pt, idx) => {
      const row: Record<string, string | number | null> = {
        timestamp: pt.timestamp,
        p95: Math.round(pt.p95),
        avg: Math.round(pt.avg),
        throughput: Number(pt.throughput.toFixed(2)),
        errorRate: Number(pt.errorRate.toFixed(2)),
      };
      baselineRuns.forEach((b, bIdx) => {
        const bSeries = baseSeriesMap[b.id];
        if (bSeries && bSeries[idx]) {
          row[`base_${bIdx}_p95`] = Math.round(bSeries[idx].p95);
        }
      });
      return row;
    });
  }, [series, baselineRuns, baseSeriesMap]);

  const baselineComparisons = useMemo(() => {
    if (!activeTarget) return [];
    return baselineRuns.map((b, idx) => {
      let curP95 = 0;
      let baseP95: number | null = null;
      if (activeTarget.kind === 'endpoint') {
        const ep = activeTarget.endpoint;
        curP95 = ep.p95;
        const match =
          b.endpoints.find(
            (e) =>
              e.endpoint === ep.endpoint &&
              (!ep.scenario || e.scenario === ep.scenario) &&
              (!ep.appName || e.appName === ep.appName)
          ) || b.endpoints.find((e) => e.endpoint === ep.endpoint);
        baseP95 = match?.p95 ?? null;
      } else if (activeTarget.kind === 'scenario') {
        const sc = activeTarget.scenario;
        curP95 = sc.p95;
        const match =
          (b.scenarios || []).find(
            (s) => s.scenario === sc.scenario && (!sc.appName || s.appName === sc.appName)
          ) || (b.scenarios || []).find((s) => s.scenario === sc.scenario);
        baseP95 = match?.p95 ?? null;
      } else {
        const ap = activeTarget.app;
        curP95 = ap.p95;
        const match = (b.apps || []).find((a) => a.appName === ap.appName);
        baseP95 = match?.p95 ?? null;
      }
      const deltaPct =
        baseP95 !== null && baseP95 > 0 ? ((curP95 - baseP95) / baseP95) * 100 : null;
      return {
        id: b.id,
        code: shortRunCode(b),
        color: BASELINE_COLORS[idx % BASELINE_COLORS.length],
        baseP95,
        deltaPct,
      };
    });
  }, [activeTarget, baselineRuns]);

  const childScenarios = useMemo(() => {
    if (!activeTarget || activeTarget.kind !== 'app') return [];
    return [...(run.scenarios || [])]
      .filter((s) => s.appName === activeTarget.app.appName)
      .sort((a, b) => b.p95 - a.p95);
  }, [activeTarget, run.scenarios]);

  const childEndpoints = useMemo(() => {
    if (!activeTarget || activeTarget.kind === 'endpoint') return [];
    if (activeTarget.kind === 'app') {
      return [...run.endpoints]
        .filter((ep) => ep.appName === activeTarget.app.appName)
        .sort((a, b) => b.p95 - a.p95);
    }
    return [...run.endpoints]
      .filter(
        (ep) =>
          ep.scenario === activeTarget.scenario.scenario &&
          (!activeTarget.scenario.appName || ep.appName === activeTarget.scenario.appName)
      )
      .sort((a, b) => b.p95 - a.p95);
  }, [activeTarget, run.endpoints]);

  const relatedErrors = useMemo(() => {
    if (!activeTarget) return [];
    const src = rawErrorDetails ?? run.errorDetails ?? [];
    if (activeTarget.kind === 'endpoint') {
      const ep = activeTarget.endpoint;
      const exact = src.filter(
        (d) =>
          d.endpoint === ep.endpoint &&
          (!ep.scenario || d.scenario === ep.scenario)
      );
      if (exact.length > 0) return exact;
      if (ep.scenario) {
        return src.filter((d) => d.scenario === ep.scenario);
      }
      return [];
    }
    if (activeTarget.kind === 'scenario') {
      const sc = activeTarget.scenario;
      return src.filter(
        (d) => d.scenario === sc.scenario && (!sc.appName || !d.appName || d.appName === sc.appName)
      );
    }
    const apName = activeTarget.app.appName;
    const byApp = src.filter((d) => d.appName === apName);
    if (byApp.length > 0) return byApp;
    const appScens = new Set((run.scenarios || []).filter((s) => s.appName === apName).map((s) => s.scenario));
    return appScens.size > 0 ? src.filter((d) => d.scenario && appScens.has(d.scenario)) : [];
  }, [activeTarget, rawErrorDetails, run.errorDetails, run.scenarios]);

  if (!activeTarget) return null;

  const rtEnabled = run.sla.rtEnabled !== false;
  const errEnabled = run.sla.errorEnabled !== false;

  const titleText =
    activeTarget.kind === 'endpoint'
      ? activeTarget.endpoint.endpoint
      : activeTarget.kind === 'scenario'
      ? activeTarget.scenario.scenario
      : activeTarget.app.appName;

  const kindLabel =
    activeTarget.kind === 'endpoint'
      ? 'Transaction Drilldown'
      : activeTarget.kind === 'scenario'
      ? 'Scenario Drilldown'
      : 'Application Drilldown';

  const slaTargetMs =
    activeTarget.kind === 'endpoint' ? activeTarget.endpoint.slaP95Ms : run.sla.p95Ms;

  const p95Breach =
    activeTarget.kind === 'endpoint'
      ? activeTarget.endpoint.rtBreached !== undefined
        ? activeTarget.endpoint.rtBreached
        : rtEnabled && activeTarget.endpoint.p95 > activeTarget.endpoint.slaP95Ms
      : activeTarget.kind === 'scenario'
      ? rtEnabled &&
        (activeTarget.scenario.passedLabels < activeTarget.scenario.totalLabels ||
          activeTarget.scenario.p95 > run.sla.p95Ms)
      : rtEnabled && activeTarget.app.p95 > run.sla.p95Ms;

  const errPct =
    activeTarget.kind === 'endpoint'
      ? activeTarget.endpoint.errorPct
      : activeTarget.kind === 'scenario'
      ? activeTarget.scenario.errorPct
      : activeTarget.app.errorPct;

  const errBreach =
    activeTarget.kind === 'endpoint'
      ? activeTarget.endpoint.errorBreached !== undefined
        ? activeTarget.endpoint.errorBreached
        : errEnabled && errPct > run.sla.errorRatePct
      : errEnabled && errPct > run.sla.errorRatePct;

  const breached = p95Breach || errBreach;

  const summaryCards = (() => {
    if (activeTarget.kind === 'endpoint') {
      const ep = activeTarget.endpoint;
      return [
        { label: 'Samples', value: ep.samples.toLocaleString(), tone: 'text-[#F9FAFB]' },
        { label: 'Avg', value: `${Math.round(ep.avg).toLocaleString()} ms`, tone: 'text-[#10B981]' },
        { label: 'P90', value: `${Math.round(ep.p90).toLocaleString()} ms`, tone: 'text-[#06B6D4]' },
        { label: 'P95', value: `${Math.round(ep.p95).toLocaleString()} ms`, tone: p95Breach ? 'text-[#EF4444]' : 'text-[#F59E0B]' },
        { label: 'P99', value: `${Math.round(ep.p99).toLocaleString()} ms`, tone: 'text-[#F9FAFB]' },
        { label: 'Max', value: `${Math.round(ep.max).toLocaleString()} ms`, tone: 'text-[#9CA3AF]' },
        { label: 'Throughput', value: `${ep.throughput.toFixed(2)} req/s`, tone: 'text-[#22D3EE]' },
        { label: 'Error %', value: `${ep.errorPct.toFixed(2)}%`, tone: ep.errorPct > 0 ? 'text-[#EF4444]' : 'text-[#10B981]' },
      ];
    }
    if (activeTarget.kind === 'scenario') {
      const sc = activeTarget.scenario;
      return [
        { label: 'Samples', value: sc.samples.toLocaleString(), tone: 'text-[#F9FAFB]' },
        { label: 'Avg', value: `${Math.round(sc.avg).toLocaleString()} ms`, tone: 'text-[#10B981]' },
        { label: 'P90', value: `${Math.round(sc.p90).toLocaleString()} ms`, tone: 'text-[#06B6D4]' },
        { label: 'P95', value: `${Math.round(sc.p95).toLocaleString()} ms`, tone: p95Breach ? 'text-[#EF4444]' : 'text-[#F59E0B]' },
        { label: 'P99', value: `${Math.round(sc.p99).toLocaleString()} ms`, tone: 'text-[#F9FAFB]' },
        {
          label: 'Tx SLA',
          value: sc.totalLabels > 0 ? (rtEnabled ? `${sc.passedLabels} / ${sc.totalLabels}` : `${sc.totalLabels} Tx`) : '—',
          tone: rtEnabled && sc.passedLabels < sc.totalLabels ? 'text-[#EF4444]' : 'text-[#10B981]',
        },
        { label: 'Throughput', value: `${sc.throughput.toFixed(2)} req/s`, tone: 'text-[#22D3EE]' },
        { label: 'Error %', value: `${sc.errorPct.toFixed(2)}%`, tone: sc.errorPct > 0 ? 'text-[#EF4444]' : 'text-[#10B981]' },
      ];
    }
    const ap = activeTarget.app;
    return [
      { label: 'Peak VUs', value: ap.peakVUs.toLocaleString(), tone: 'text-[#A5B4FC]' },
      { label: 'Samples', value: ap.samples.toLocaleString(), tone: 'text-[#F9FAFB]' },
      { label: 'Avg', value: `${Math.round(ap.avg).toLocaleString()} ms`, tone: 'text-[#10B981]' },
      { label: 'P90', value: `${Math.round(ap.p90).toLocaleString()} ms`, tone: 'text-[#06B6D4]' },
      { label: 'P95', value: `${Math.round(ap.p95).toLocaleString()} ms`, tone: p95Breach ? 'text-[#EF4444]' : 'text-[#F59E0B]' },
      { label: 'P99', value: `${Math.round(ap.p99).toLocaleString()} ms`, tone: 'text-[#F9FAFB]' },
      { label: 'Throughput', value: `${ap.throughput.toFixed(2)} req/s`, tone: 'text-[#22D3EE]' },
      { label: 'Error %', value: `${ap.errorPct.toFixed(2)}%`, tone: ap.errorPct > 0 ? 'text-[#EF4444]' : 'text-[#10B981]' },
    ];
  })();

  const isLight = theme === 'light';
  const gridStroke = isLight ? '#CBD5E1' : '#1F2937';
  const tickFill = isLight ? '#475569' : '#9CA3AF';
  const tooltipBg = isLight ? '#F1F5F9' : '#0B0F19';
  const tooltipBorder = isLight ? '#C5D0DE' : '#1F2937';

  const handleCopyPng = async () => {
    if (!chartRef.current) return;
    const status = await copyChartContainerAsPng(
      chartRef.current,
      `${titleText} — P95 & Throughput Timeline`,
      theme
    );
    if (status === 'copied' || status === 'downloaded') {
      setCopiedPng(true);
      setTimeout(() => setCopiedPng(false), 1800);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-[1px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`${kindLabel} for ${titleText}`}
    >
      <div
        className="flex h-full w-full max-w-2xl flex-col border-l border-[#1F2937] bg-[#0B0F19] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#1F2937] bg-[#111827] px-5 py-3.5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              {canGoBack && onBack && (
                <button
                  type="button"
                  onClick={onBack}
                  className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-1.5 py-0.5 text-[10px] font-medium text-[#D1D5DB] hover:border-[#374151] hover:text-[#F9FAFB]"
                  title="Return to previous drilldown"
                >
                  <ArrowLeft className="h-3 w-3" />
                  Back
                </button>
              )}
              <span className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-[#06B6D4]">
                {activeTarget.kind === 'app' && <Boxes className="h-3 w-3" />}
                {activeTarget.kind === 'scenario' && <Layers className="h-3 w-3" />}
                {kindLabel}
              </span>
              {!rtEnabled && !errEnabled ? (
                <span className="rounded bg-[#1F2937] px-1.5 py-0.5 text-[10px] font-semibold text-[#9CA3AF]">
                  INFO
                </span>
              ) : breached ? (
                <span className="inline-flex items-center gap-1 rounded bg-[#EF4444]/15 px-1.5 py-0.5 text-[10px] font-semibold text-[#EF4444]">
                  <XCircle className="h-3 w-3" />
                  SLA BREACH
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded bg-[#10B981]/15 px-1.5 py-0.5 text-[10px] font-semibold text-[#10B981]">
                  <CheckCircle2 className="h-3 w-3" />
                  SLA PASS
                </span>
              )}
              {activeTarget.kind === 'app' && activeTarget.app.apdexScore !== undefined && (
                <span className="metric-num rounded border border-[#06B6D4]/35 bg-[#06B6D4]/10 px-1.5 py-0.5 text-[10px] font-semibold text-[#22D3EE]">
                  Apdex {activeTarget.app.apdexScore.toFixed(2)}
                  {activeTarget.app.apdexRating ? ` (${activeTarget.app.apdexRating})` : ''}
                </span>
              )}
            </div>
            <h2 className="metric-num mt-1 break-all text-sm font-bold text-[#F9FAFB]">
              {titleText}
            </h2>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[#9CA3AF]">
              {activeTarget.kind === 'endpoint' && activeTarget.endpoint.scenario && (
                <span>
                  Scenario: <strong className="text-[#D1D5DB]">{activeTarget.endpoint.scenario}</strong>
                </span>
              )}
              {activeTarget.kind === 'endpoint' && activeTarget.endpoint.appName && (
                <span>
                  App: <strong className="text-[#D1D5DB]">{activeTarget.endpoint.appName}</strong>
                </span>
              )}
              {activeTarget.kind === 'scenario' && activeTarget.scenario.appName && (
                <span>
                  App: <strong className="text-[#D1D5DB]">{activeTarget.scenario.appName}</strong>
                </span>
              )}
              <span>
                SLA Target:{' '}
                <strong className="metric-num text-[#D1D5DB]">
                  {slaTargetMs.toLocaleString()} ms
                </strong>
              </span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {activeTarget.kind === 'app' && onScopeApp && (
              <button
                type="button"
                onClick={() => {
                  onScopeApp(activeTarget.app.appName);
                  onClose();
                }}
                className="inline-flex items-center gap-1 rounded-md border border-[#06B6D4]/40 bg-[#06B6D4]/15 px-2 py-1 text-[11px] font-medium text-[#22D3EE] hover:bg-[#06B6D4]/25"
                title={`Filter the entire dashboard to ${activeTarget.app.appName}`}
              >
                Scope
                <ArrowRight className="h-3 w-3" />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-[#1F2937] bg-[#0B0F19] p-1.5 text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]"
              title="Close (Esc)"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {/* 8-Metric Summary Strip */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {summaryCards.map((m) => (
              <div
                key={m.label}
                className="rounded-md border border-[#1F2937] bg-[#111827] px-3 py-2"
              >
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  {m.label}
                </div>
                <div className={`metric-num mt-0.5 text-sm font-bold ${m.tone}`}>{m.value}</div>
              </div>
            ))}
          </div>

          {/* Per-Baseline P95 Deltas */}
          {baselineComparisons.length > 0 && (
            <div className="rounded-md border border-[#1F2937] bg-[#111827] p-3">
              <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                Baseline P95 Comparison
              </div>
              <div className="flex flex-wrap gap-2">
                {baselineComparisons.map((b) => {
                  const improved = b.deltaPct !== null && b.deltaPct < 0;
                  const regressed = b.deltaPct !== null && b.deltaPct > 0;
                  return (
                    <div
                      key={b.id}
                      className="flex items-center gap-2 rounded border border-[#1F2937] bg-[#0B0F19]/80 px-2.5 py-1.5 text-xs"
                    >
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: b.color }}
                      />
                      <span className="font-semibold text-[#D1D5DB]">{b.code}</span>
                      <span className="metric-num text-[#9CA3AF]">
                        {b.baseP95 !== null ? `${Math.round(b.baseP95).toLocaleString()} ms` : '—'}
                      </span>
                      {b.deltaPct !== null && (
                        <span
                          className={`metric-num inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-bold ${
                            Math.abs(b.deltaPct) < 0.05
                              ? 'bg-[#1F2937] text-[#9CA3AF]'
                              : improved
                              ? 'bg-[#10B981]/15 text-[#10B981]'
                              : 'bg-[#EF4444]/15 text-[#EF4444]'
                          }`}
                        >
                          {regressed && <TrendingUp className="h-2.5 w-2.5" />}
                          {improved && <TrendingDown className="h-2.5 w-2.5" />}
                          {b.deltaPct > 0 ? '+' : ''}
                          {b.deltaPct.toFixed(1)}%
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Isolated Latency & Throughput Timeline */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-[#1F2937] px-3.5 py-2.5">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                  {activeTarget.kind === 'app'
                    ? 'Application P95 & Throughput Timeline'
                    : activeTarget.kind === 'scenario'
                    ? 'Scenario P95 & Throughput Timeline'
                    : 'Transaction P95 & Throughput Timeline'}
                </h3>
                <p className="text-[11px] text-[#9CA3AF]">
                  Isolated time-series for this {activeTarget.kind === 'endpoint' ? 'transaction' : activeTarget.kind}{' '}
                  {baselineRuns.length > 0 ? 'with selected baseline P95 overlays' : ''}
                </p>
              </div>
              {chartData.length > 0 && (
                <button
                  type="button"
                  onClick={handleCopyPng}
                  className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[11px] font-medium text-[#D1D5DB] hover:border-[#06B6D4] hover:text-[#22D3EE]"
                >
                  {copiedPng ? (
                    <>
                      <Check className="h-3 w-3 text-[#10B981]" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Camera className="h-3 w-3" />
                      Copy PNG
                    </>
                  )}
                </button>
              )}
            </div>

            <div ref={chartRef} className="p-3">
              {loading ? (
                <div className="flex h-56 items-center justify-center gap-2 text-xs text-[#9CA3AF]">
                  <Loader2 className="h-4 w-4 animate-spin text-[#06B6D4]" />
                  Querying {activeTarget.kind === 'endpoint' ? 'transaction' : activeTarget.kind} timeline from DuckDB...
                </div>
              ) : chartData.length === 0 ? (
                <div className="flex h-44 items-center justify-center px-4 text-center text-xs text-[#9CA3AF]">
                  {offlineMode
                    ? 'Isolated time-series queries require the live DuckDB server. Full summary percentiles, baseline deltas, child breakdowns, and errors are shown above and below.'
                    : `No time-series buckets available for this ${activeTarget.kind === 'endpoint' ? 'transaction' : activeTarget.kind}.`}
                </div>
              ) : (
                <div className="h-60 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <ComposedChart
                      data={chartData}
                      margin={{ top: 8, right: 12, left: 0, bottom: 0 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} />
                      <XAxis
                        dataKey="timestamp"
                        tick={{ fill: tickFill, fontSize: 10 }}
                        minTickGap={24}
                      />
                      <YAxis
                        yAxisId="ms"
                        tick={{ fill: tickFill, fontSize: 10 }}
                        width={48}
                        tickFormatter={(v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : `${v}`)}
                      />
                      <YAxis
                        yAxisId="tps"
                        orientation="right"
                        tick={{ fill: tickFill, fontSize: 10 }}
                        width={36}
                      />
                      <Tooltip
                        contentStyle={{
                          backgroundColor: tooltipBg,
                          borderColor: tooltipBorder,
                          borderRadius: 6,
                          fontSize: 11,
                          color: isLight ? '#0F172A' : '#F9FAFB',
                        }}
                      />
                      <Legend wrapperStyle={{ fontSize: 11 }} />
                      {rtEnabled && slaTargetMs > 0 && (
                        <ReferenceLine
                          yAxisId="ms"
                          y={slaTargetMs}
                          stroke="#EF4444"
                          strokeDasharray="5 4"
                          label={{
                            value: `SLA ${slaTargetMs}ms`,
                            position: 'insideTopRight',
                            fill: '#EF4444',
                            fontSize: 10,
                          }}
                        />
                      )}
                      <Area
                        yAxisId="ms"
                        type="monotone"
                        dataKey="p95"
                        name="P95 (ms)"
                        stroke="#F59E0B"
                        fill="#F59E0B"
                        fillOpacity={0.14}
                        strokeWidth={2}
                        dot={false}
                      />
                      <Line
                        yAxisId="ms"
                        type="monotone"
                        dataKey="avg"
                        name="Avg (ms)"
                        stroke="#10B981"
                        strokeWidth={1.5}
                        dot={false}
                      />
                      <Line
                        yAxisId="tps"
                        type="monotone"
                        dataKey="throughput"
                        name="TPS (req/s)"
                        stroke="#06B6D4"
                        strokeWidth={1.5}
                        dot={false}
                      />
                      {baselineRuns.map((b, bIdx) =>
                        baseSeriesMap[b.id]?.length ? (
                          <Line
                            key={b.id}
                            yAxisId="ms"
                            type="monotone"
                            dataKey={`base_${bIdx}_p95`}
                            name={`${shortRunCode(b)} P95`}
                            stroke={BASELINE_COLORS[bIdx % BASELINE_COLORS.length]}
                            strokeWidth={1.5}
                            strokeDasharray="5 4"
                            dot={false}
                          />
                        ) : null
                      )}
                    </ComposedChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          </div>

          {/* Child Scenarios Breakdown (Application Drilldown) */}
          {activeTarget.kind === 'app' && childScenarios.length > 0 && (
            <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b border-[#1F2937] px-3.5 py-2">
                <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                  <Layers className="h-3.5 w-3.5 text-[#06B6D4]" />
                  Scenarios in {activeTarget.app.appName}
                </span>
                <span className="metric-num text-[11px] text-[#9CA3AF]">
                  {childScenarios.length} scenario{childScenarios.length === 1 ? '' : 's'} · click to drill in
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                      <th className="px-3 py-1.5">Scenario</th>
                      <th className="px-3 py-1.5 text-right">Samples</th>
                      <th className="px-3 py-1.5 text-right">TPS</th>
                      <th className="px-3 py-1.5 text-right">P95</th>
                      <th className="px-3 py-1.5 text-right">Err %</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1F2937]/70">
                    {childScenarios.map((sc) => (
                      <tr
                        key={`${sc.appName}-${sc.scenario}`}
                        onClick={() => onNavigateTarget?.({ kind: 'scenario', scenario: sc })}
                        className="cursor-pointer hover:bg-[#1F2937]/40"
                        title={`Drill into scenario ${sc.scenario}`}
                      >
                        <td className="px-3 py-1.5 font-medium text-[#22D3EE]">{sc.scenario}</td>
                        <td className="metric-num px-3 py-1.5 text-right text-[#9CA3AF]">
                          {sc.samples.toLocaleString()}
                        </td>
                        <td className="metric-num px-3 py-1.5 text-right text-[#06B6D4]">
                          {sc.throughput.toFixed(2)}
                        </td>
                        <td className="metric-num px-3 py-1.5 text-right font-semibold text-[#F59E0B]">
                          {Math.round(sc.p95).toLocaleString()} ms
                        </td>
                        <td
                          className={`metric-num px-3 py-1.5 text-right ${
                            sc.errorPct > 0 ? 'text-[#EF4444] font-semibold' : 'text-[#10B981]'
                          }`}
                        >
                          {sc.errorPct.toFixed(2)}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Child Transactions Breakdown (Application & Scenario Drilldowns) */}
          {activeTarget.kind !== 'endpoint' && childEndpoints.length > 0 && (
            <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b border-[#1F2937] px-3.5 py-2">
                <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                  <Flame className="h-3.5 w-3.5 text-[#F59E0B]" />
                  {activeTarget.kind === 'app'
                    ? 'Top Slowest Transactions'
                    : `Transactions in ${activeTarget.scenario.scenario}`}
                </span>
                <span className="metric-num text-[11px] text-[#9CA3AF]">
                  {activeTarget.kind === 'app'
                    ? `Top ${Math.min(6, childEndpoints.length)} of ${childEndpoints.length}`
                    : `${childEndpoints.length} tx`} · click to drill in
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                      <th className="px-3 py-1.5">Transaction</th>
                      <th className="px-3 py-1.5 text-right">Samples</th>
                      <th className="px-3 py-1.5 text-right">P95</th>
                      <th className="px-3 py-1.5 text-right">Err %</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1F2937]/70">
                    {(activeTarget.kind === 'app' ? childEndpoints.slice(0, 6) : childEndpoints.slice(0, 20)).map((ep) => {
                      const epBreach =
                        ep.rtBreached !== undefined ? ep.rtBreached : rtEnabled && ep.p95 > ep.slaP95Ms;
                      return (
                        <tr
                          key={`${ep.scenario || ''}-${ep.endpoint}`}
                          onClick={() => onNavigateTarget?.({ kind: 'endpoint', endpoint: ep })}
                          className="cursor-pointer hover:bg-[#1F2937]/40"
                          title={`Drill into transaction ${ep.endpoint}`}
                        >
                          <td className="metric-num max-w-[280px] truncate px-3 py-1.5 font-medium text-[#22D3EE]">
                            {ep.endpoint}
                          </td>
                          <td className="metric-num px-3 py-1.5 text-right text-[#9CA3AF]">
                            {ep.samples.toLocaleString()}
                          </td>
                          <td
                            className={`metric-num px-3 py-1.5 text-right font-semibold ${
                              epBreach ? 'text-[#EF4444]' : 'text-[#F59E0B]'
                            }`}
                          >
                            {Math.round(ep.p95).toLocaleString()} ms
                          </td>
                          <td
                            className={`metric-num px-3 py-1.5 text-right ${
                              ep.errorPct > 0 ? 'text-[#EF4444] font-semibold' : 'text-[#10B981]'
                            }`}
                          >
                            {ep.errorPct.toFixed(2)}%
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Related Sub-Sampler Errors */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-3.5 py-2.5">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-3.5 w-3.5 text-[#EF4444]" />
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                  Related Sub-Sampler Errors
                </h3>
                <span className="rounded-full border border-[#06B6D4]/30 bg-[#06B6D4]/10 px-2 py-0.5 text-[10px] font-semibold text-[#22D3EE]">
                  Sub-sampler level · Unfiltered
                </span>
              </div>
              <span className="metric-num text-[11px] text-[#9CA3AF]">
                {relatedErrors.length} {relatedErrors.length === 1 ? 'group' : 'groups'}
              </span>
            </div>

            {relatedErrors.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-[#10B981]">
                No sub-sampler failures recorded for this {activeTarget.kind === 'endpoint' ? 'transaction or scenario' : activeTarget.kind}.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                      <th className="px-3 py-1.5">Code</th>
                      <th className="px-3 py-1.5">Sub-Sampler / Message</th>
                      <th className="px-3 py-1.5">URL</th>
                      <th className="px-3 py-1.5 text-right">Count</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1F2937]/70">
                    {relatedErrors.slice(0, 25).map((err, idx) => (
                      <tr key={`${err.endpoint}-${err.responseCode}-${idx}`}>
                        <td className="px-3 py-2 align-top">
                          <span className="metric-num rounded border border-[#EF4444]/30 bg-[#EF4444]/15 px-1.5 py-0.5 text-[10px] font-semibold text-[#EF4444]">
                            {err.responseCode}
                          </span>
                        </td>
                        <td className="px-3 py-2 align-top">
                          <div className="metric-num font-medium text-[#F9FAFB]">
                            {err.endpoint}
                          </div>
                          <div className="mt-0.5 text-[11px] text-[#9CA3AF]">
                            {err.failureMessage || err.responseMessage || '—'}
                          </div>
                        </td>
                        <td className="metric-num max-w-[200px] break-all px-3 py-2 align-top text-[11px] text-[#9CA3AF]">
                          {err.url || '—'}
                        </td>
                        <td className="metric-num px-3 py-2 text-right align-top font-semibold text-[#F9FAFB]">
                          {err.count.toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
