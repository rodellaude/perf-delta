/**
 * Applications, Scenarios, Transactions & Compare Breakdown (`EndpointAndErrorsSection.tsx`)
 *
 * Renders the full-width sortable/searchable analytical tables for each deep-dive tab
 * (`applications`, `scenarios`, `endpoints`, and `compare` vs Baseline Scorecard) with
 * SLA breach highlighting and inline Baseline Delta (`▲`/`▼` %) indicators.
 */
import React, { useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  Camera,
  Check,
  Columns2,
  Copy,
  Download,
  FileSpreadsheet,
  Filter,
  GitCompare,
  Layers,
  Search,
  ShieldAlert,
  Table2,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  AppHealthMetric,
  AssertionFailure,
  EndpointMetric,
  HttpErrorGroup,
  PerformanceTestRun,
  ScenarioMetric,
} from '../types/performance';
import { copyChartContainerAsPng } from '../utils/chartExport';
import { exportTransactionBreakdownToExcel } from '../utils/excelExport';

const COMPARE_BAR_COLORS = ['#A855F7', '#EC4899', '#14B8A6', '#94A3B8'];

interface EndpointAndErrorsSectionProps {
  run: PerformanceTestRun;
  baselineRun?: PerformanceTestRun | null;
  baselineRuns?: PerformanceTestRun[];
  selectedApp: string;
  onSelectApp: (app: string) => void;
  endpoints: EndpointMetric[];
  apps?: AppHealthMetric[];
  scenarios?: ScenarioMetric[];
  httpErrors: HttpErrorGroup[];
  assertionFailures: AssertionFailure[];
  errorRateSlaPct: number;
  forcedView?: 'applications' | 'endpoints' | 'scenarios' | 'compare';
  theme?: 'dark' | 'light';
  onSelectTransaction?: (ep: EndpointMetric) => void;
  onSelectScenario?: (sc: ScenarioMetric) => void;
  onSelectAppDrilldown?: (app: AppHealthMetric) => void;
}

function shortBaseTag(run: PerformanceTestRun): string {
  const m = run.name.match(/#([^\s]+)$/);
  if (m) return `#${m[1]}`;
  return `#${run.id.replace(/^vault-[a-z0-9_]+-/i, '')}`;
}

type SortKey = keyof Pick<
  EndpointMetric,
  'endpoint' | 'samples' | 'avg' | 'p90' | 'p95' | 'p99' | 'max' | 'throughput' | 'errorPct'
>;

type ViewMode = 'split' | 'applications' | 'endpoints' | 'scenarios' | 'compare' | 'errors';

function InlineDelta({
  cur,
  base,
  lowerIsBetter,
}: {
  cur: number;
  base?: number;
  lowerIsBetter: boolean;
}) {
  if (base === undefined || !Number.isFinite(base)) {
    return <span className="text-[#6B7280]">—</span>;
  }
  if (base === 0 && cur === 0) {
    return <span className="text-[#9CA3AF]">0.0%</span>;
  }
  const pct = base === 0 ? 100 : ((cur - base) / Math.abs(base)) * 100;
  const neutral = Math.abs(pct) < 0.5;
  const good = lowerIsBetter ? pct < 0 : pct > 0;
  const sign = pct > 0 ? '+' : '';
  const color = neutral
    ? 'text-[#9CA3AF]'
    : good
    ? 'text-[#10B981]'
    : 'text-[#EF4444]';
  return (
    <span className={`metric-num font-semibold ${color}`}>
      {neutral ? '•' : pct > 0 ? '▲' : '▼'} {sign}
      {pct.toFixed(1)}%
    </span>
  );
}

export const EndpointAndErrorsSection: React.FC<EndpointAndErrorsSectionProps> = ({
  run,
  baselineRun,
  baselineRuns,
  selectedApp,
  onSelectApp,
  endpoints,
  apps = [],
  scenarios = [],
  httpErrors,
  assertionFailures,
  errorRateSlaPct,
  forcedView,
  theme = 'dark',
  onSelectTransaction,
  onSelectScenario,
  onSelectAppDrilldown,
}) => {
  const [internalViewMode, setViewMode] = useState<ViewMode>('split');
  const viewMode: ViewMode = forcedView ?? internalViewMode;
  const [search, setSearch] = useState('');
  const [onlyBreaches, setOnlyBreaches] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>('p95');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [copiedMd, setCopiedMd] = useState(false);
  const [exportedExcel, setExportedExcel] = useState(false);
  const [showTxChart, setShowTxChart] = useState(true);
  const [barCopyState, setBarCopyState] = useState<'idle' | 'copied' | 'downloaded'>('idle');
  const txBarChartRef = useRef<HTMLDivElement>(null);

  const isLight = theme === 'light';
  const rtEnabled = run.sla.rtEnabled !== false;
  const errEnabled = run.sla.errorEnabled !== false;

  const effectiveBaselines = useMemo<PerformanceTestRun[]>(() => {
    if (baselineRuns && baselineRuns.length > 0) return baselineRuns;
    return baselineRun ? [baselineRun] : [];
  }, [baselineRuns, baselineRun]);

  const baseLookups = useMemo(() => {
    return effectiveBaselines.map((b) => {
      const epMap = new Map<string, EndpointMetric>();
      for (const ep of b.endpoints) epMap.set(ep.endpoint, ep);
      const scMap = new Map<string, ScenarioMetric>();
      for (const sc of b.scenarios || []) scMap.set(`${sc.appName}|${sc.scenario}`, sc);
      const appMap = new Map<string, AppHealthMetric>();
      for (const ap of b.apps || []) appMap.set(ap.appName, ap);
      return { run: b, tag: shortBaseTag(b), epMap, scMap, appMap };
    });
  }, [effectiveBaselines]);

  const appFilteredEndpoints = useMemo(() => {
    if (selectedApp === 'ALL') return endpoints;
    return endpoints.filter((e) => e.appName === selectedApp);
  }, [endpoints, selectedApp]);

  const appFilteredScenarios = useMemo(() => {
    if (selectedApp === 'ALL') return scenarios;
    return scenarios.filter((s) => s.appName === selectedApp);
  }, [scenarios, selectedApp]);

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'endpoint' ? 'asc' : 'desc');
    }
  };

  const filteredEndpoints = useMemo(() => {
    return appFilteredEndpoints
      .filter((ep) => {
        const matchesSearch = ep.endpoint
          .toLowerCase()
          .includes(search.trim().toLowerCase());
        const p95Breach = ep.rtBreached !== undefined ? ep.rtBreached : rtEnabled && ep.p95 > ep.slaP95Ms;
        const errBreach = ep.errorBreached !== undefined ? ep.errorBreached : errEnabled && ep.errorPct > errorRateSlaPct;
        const breached = p95Breach || errBreach;
        return matchesSearch && (!onlyBreaches || breached);
      })
      .sort((a, b) => {
        const valA = a[sortKey];
        const valB = b[sortKey];
        if (typeof valA === 'string' && typeof valB === 'string') {
          return sortDir === 'asc'
            ? valA.localeCompare(valB)
            : valB.localeCompare(valA);
        }
        return sortDir === 'asc'
          ? Number(valA) - Number(valB)
          : Number(valB) - Number(valA);
      });
  }, [appFilteredEndpoints, search, onlyBreaches, sortKey, sortDir, errorRateSlaPct, rtEnabled, errEnabled]);

  const breachCount = useMemo(
    () =>
      appFilteredEndpoints.filter((ep) => {
        const p95Breach = ep.rtBreached !== undefined ? ep.rtBreached : rtEnabled && ep.p95 > ep.slaP95Ms;
        const errBreach = ep.errorBreached !== undefined ? ep.errorBreached : errEnabled && ep.errorPct > errorRateSlaPct;
        return p95Breach || errBreach;
      }).length,
    [appFilteredEndpoints, errorRateSlaPct, rtEnabled, errEnabled]
  );

  const totalErrorCount = useMemo(
    () => httpErrors.reduce((acc, g) => acc + g.count, 0),
    [httpErrors]
  );

  const renderSortIcon = (key: SortKey) => {
    if (sortKey !== key) {
      return <ArrowUpDown className="h-3 w-3 text-[#4B5563]" />;
    }
    return sortDir === 'asc' ? (
      <ArrowUp className="h-3 w-3 text-[#06B6D4]" />
    ) : (
      <ArrowDown className="h-3 w-3 text-[#06B6D4]" />
    );
  };

  const columns: { key: SortKey; label: string; align: 'left' | 'right' }[] = [
    { key: 'endpoint', label: 'Endpoint / Transaction', align: 'left' },
    { key: 'samples', label: 'Samples', align: 'right' },
    { key: 'avg', label: 'Avg (ms)', align: 'right' },
    { key: 'p90', label: 'P90 (ms)', align: 'right' },
    { key: 'p95', label: 'P95 (ms)', align: 'right' },
    { key: 'p99', label: 'P99 (ms)', align: 'right' },
    { key: 'max', label: 'Max (ms)', align: 'right' },
    { key: 'throughput', label: 'RPS', align: 'right' },
    { key: 'errorPct', label: 'Error %', align: 'right' },
  ];

  return (
    <section className="space-y-3">
      {/* Toolbar: View Mode Tabs (hidden when controlled by SideNav) + App Filter Pills + Search */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {!forcedView && (
          <div className="inline-flex flex-wrap items-center rounded-md border border-[#1F2937] bg-[#111827] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setViewMode('split')}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 font-medium transition-colors ${
                viewMode === 'split'
                  ? 'bg-[#1F2937] text-[#F9FAFB]'
                  : 'text-[#9CA3AF] hover:text-[#F9FAFB]'
              }`}
            >
              <Columns2 className="h-3.5 w-3.5" />
              Split View
            </button>
            <button
              type="button"
              onClick={() => setViewMode('endpoints')}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 font-medium transition-colors ${
                viewMode === 'endpoints'
                  ? 'bg-[#1F2937] text-[#F9FAFB]'
                  : 'text-[#9CA3AF] hover:text-[#F9FAFB]'
              }`}
            >
              <Table2 className="h-3.5 w-3.5" />
              Transactions ({appFilteredEndpoints.length})
            </button>
            {scenarios.length > 0 && (
              <button
                type="button"
                onClick={() => setViewMode('scenarios')}
                className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 font-medium transition-colors ${
                  viewMode === 'scenarios'
                    ? 'bg-[#1F2937] text-[#F9FAFB]'
                    : 'text-[#9CA3AF] hover:text-[#F9FAFB]'
                }`}
              >
                <Layers className="h-3.5 w-3.5" />
                Scenarios ({appFilteredScenarios.length})
              </button>
            )}
            {(baselineRun || apps.length > 0) && (
              <button
                type="button"
                onClick={() => setViewMode('compare')}
                className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 font-medium transition-colors ${
                  viewMode === 'compare'
                    ? 'bg-[#1F2937] text-[#F9FAFB]'
                    : 'text-[#9CA3AF] hover:text-[#F9FAFB]'
                }`}
              >
                <GitCompare className="h-3.5 w-3.5" />
                {baselineRun ? 'Compare vs Base' : 'App Health'}
              </button>
            )}
            <button
              type="button"
              onClick={() => setViewMode('errors')}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 font-medium transition-colors ${
                viewMode === 'errors'
                  ? 'bg-[#1F2937] text-[#F9FAFB]'
                  : 'text-[#9CA3AF] hover:text-[#F9FAFB]'
              }`}
            >
              <AlertOctagon className="h-3.5 w-3.5" />
              Errors ({totalErrorCount.toLocaleString()})
            </button>
          </div>
          )}

          {/* App Filter Pills */}
          {apps.length > 0 && (
            <div className="inline-flex flex-wrap items-center gap-1 rounded-md border border-[#1F2937] bg-[#111827] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => onSelectApp('ALL')}
                className={`rounded px-2 py-1 font-medium transition-colors ${
                  selectedApp === 'ALL'
                    ? 'bg-[#06B6D4]/20 text-[#22D3EE]'
                    : 'text-[#9CA3AF] hover:text-[#F9FAFB]'
                }`}
              >
                All Apps ({apps.length})
              </button>
              {apps.map((a) => (
                <button
                  key={a.appName}
                  type="button"
                  onClick={() => onSelectApp(a.appName)}
                  className={`rounded px-2 py-1 font-medium transition-colors ${
                    selectedApp === a.appName
                      ? 'bg-[#06B6D4]/20 text-[#22D3EE]'
                      : 'text-[#9CA3AF] hover:text-[#F9FAFB]'
                  }`}
                >
                  {a.appName}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Search & SLA Breach Filter */}
        {(viewMode === 'split' || viewMode === 'endpoints') && (
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#9CA3AF]" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter endpoint..."
                className="w-52 rounded-md border border-[#1F2937] bg-[#111827] py-1 pl-8 pr-2.5 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => setOnlyBreaches((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                onlyBreaches
                  ? 'border-[#EF4444]/50 bg-[#EF4444]/15 text-[#EF4444]'
                  : 'border-[#1F2937] bg-[#111827] text-[#9CA3AF] hover:text-[#F9FAFB]'
              }`}
            >
              <Filter className="h-3 w-3" />
              SLA Breaches ({breachCount})
            </button>
          </div>
        )}
      </div>

      {/* Scenarios Breakdown Tab */}
      {viewMode === 'scenarios' && (
        <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
          <div className="flex items-center justify-between border-b border-[#1F2937] px-3.5 py-2.5">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
              Scenario Breakdown (Thread Groups)
            </h3>
            <span className="metric-num text-[11px] text-[#9CA3AF]">
              {appFilteredScenarios.length} scenarios
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  <th className="px-3 py-2">App</th>
                  <th className="px-3 py-2">Scenario</th>
                  <th className="px-3 py-2 text-right">Requests</th>
                  <th className="px-3 py-2 text-right">TPS</th>
                  <th className="px-3 py-2 text-right">P95 (ms)</th>
                  {baseLookups.map((bl) => (
                    <th key={bl.run.id} className="whitespace-nowrap px-3 py-2 text-right">
                      {baseLookups.length === 1 ? 'vs Base P95' : `vs ${bl.tag} P95`}
                    </th>
                  ))}
                  <th className="px-3 py-2 text-right">Tx SLA</th>
                  <th className="px-3 py-2 text-right">Error %</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1F2937]/70">
                {appFilteredScenarios.map((sc) => {
                  const hasSlaFail = rtEnabled && sc.passedLabels < sc.totalLabels;
                  return (
                    <tr
                      key={`${sc.appName}|${sc.scenario}`}
                      onClick={() => onSelectScenario?.(sc)}
                      className={`${onSelectScenario ? 'cursor-pointer ' : ''}${hasSlaFail ? 'bg-[#EF4444]/[0.07] hover:bg-[#EF4444]/[0.12]' : 'hover:bg-[#1F2937]/40'}`}
                      title={onSelectScenario ? 'Click to inspect scenario timeline, transactions, and errors' : undefined}
                    >
                      <td className="px-3 py-2 font-medium text-[#9CA3AF]">{sc.appName}</td>
                      <td className="metric-num px-3 py-2 font-medium text-[#F9FAFB]">{sc.scenario}</td>
                      <td className="metric-num px-3 py-2 text-right text-[#9CA3AF]">
                        {sc.samples.toLocaleString()}
                      </td>
                      <td className="metric-num px-3 py-2 text-right text-[#06B6D4]">
                        {sc.throughput.toFixed(2)}
                      </td>
                      <td className="metric-num px-3 py-2 text-right font-semibold text-[#F59E0B]">
                        {sc.p95.toLocaleString()}
                      </td>
                      {baseLookups.map((bl) => {
                        const baseSc = bl.scMap.get(`${sc.appName}|${sc.scenario}`);
                        return (
                          <td
                            key={bl.run.id}
                            className="whitespace-nowrap px-3 py-2 text-right"
                            title={baseSc ? `${bl.tag}: ${baseSc.p95.toLocaleString()} ms` : undefined}
                          >
                            <InlineDelta cur={sc.p95} base={baseSc?.p95} lowerIsBetter={true} />
                          </td>
                        );
                      })}
                      <td className="metric-num px-3 py-2 text-right text-[#F9FAFB]">
                        {rtEnabled ? `${sc.passedLabels} / ${sc.totalLabels}` : `${sc.totalLabels} Tx`}
                      </td>
                      <td
                        className={`metric-num px-3 py-2 text-right font-semibold ${
                          sc.errorPct > errorRateSlaPct && errEnabled
                            ? 'text-[#EF4444]'
                            : sc.errorPct > 0
                            ? 'text-[#F59E0B]'
                            : 'text-[#10B981]'
                        }`}
                      >
                        {sc.errorPct.toFixed(2)}%
                      </td>
                    </tr>
                  );
                })}
                {appFilteredScenarios.length === 0 && (
                  <tr>
                    <td
                      colSpan={7 + baseLookups.length}
                      className="px-4 py-8 text-center text-xs text-[#9CA3AF]"
                    >
                      No scenario (thread group) records available for this run. If using the live server, restart <code className="text-[#22D3EE]">launch-dashboard.ps1</code> or register runs with <code className="text-[#22D3EE]">register.ps1</code>.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Applications Breakdown Tab */}
      {viewMode === 'applications' && (
        <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-3.5 py-2.5">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                Application Performance Breakdown
              </h3>
              <p className="text-[11px] text-[#9CA3AF]">
                Click any application row to open its drilldown drawer, or click <strong className="text-[#D1D5DB]">Scope →</strong> to filter the dashboard.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6B7280]" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter applications..."
                  className="w-48 rounded-md border border-[#1F2937] bg-[#0B0F19] py-1 pl-8 pr-2.5 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>
              <span className="metric-num text-[11px] text-[#9CA3AF]">
                {apps.length} app{apps.length === 1 ? '' : 's'}
              </span>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  <th className="px-3 py-2">Application</th>
                  <th className="px-3 py-2 text-right">Peak VUs</th>
                  <th className="px-3 py-2 text-right">Samples</th>
                  <th className="px-3 py-2 text-right">TPS</th>
                  {baseLookups.length === 1 && <th className="px-3 py-2 text-right">TPS Δ</th>}
                  <th className="px-3 py-2 text-right">Avg (ms)</th>
                  <th className="px-3 py-2 text-right">P90 (ms)</th>
                  <th className="px-3 py-2 text-right">P95 (ms)</th>
                  {baseLookups.map((bl) => (
                    <th key={bl.run.id} className="whitespace-nowrap px-3 py-2 text-right">
                      {baseLookups.length === 1 ? 'P95 Δ' : `vs ${bl.tag} P95`}
                    </th>
                  ))}
                  <th className="px-3 py-2 text-right">P99 (ms)</th>
                  <th className="px-3 py-2 text-right">Error %</th>
                  <th className="px-3 py-2 text-right">Apdex</th>
                  <th className="px-3 py-2 text-right">RT SLA</th>
                  <th className="no-print px-3 py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1F2937]/70">
                {apps
                  .filter((a) => !search.trim() || a.appName.toLowerCase().includes(search.trim().toLowerCase()))
                  .map((a) => {
                    const primaryBaseApp = baseLookups[0]?.appMap.get(a.appName);
                    const appEps = endpoints.filter((ep) => ep.appName === a.appName);
                    const totalTx = appEps.length;
                    const passedTx = appEps.filter((ep) => {
                      const p95B = ep.rtBreached !== undefined ? ep.rtBreached : rtEnabled && ep.p95 > ep.slaP95Ms;
                      return !p95B;
                    }).length;
                    const apScore = a.apdexScore;
                    const apColor =
                      apScore === undefined
                        ? 'text-[#9CA3AF]'
                        : apScore >= 0.94
                        ? 'border-[#10B981]/40 bg-[#10B981]/15 text-[#10B981]'
                        : apScore >= 0.85
                        ? 'border-[#06B6D4]/40 bg-[#06B6D4]/15 text-[#22D3EE]'
                        : apScore >= 0.7
                        ? 'border-[#F59E0B]/40 bg-[#F59E0B]/15 text-[#F59E0B]'
                        : 'border-[#EF4444]/40 bg-[#EF4444]/15 text-[#EF4444]';
                    return (
                      <tr
                        key={a.appName}
                        onClick={() => onSelectAppDrilldown?.(a)}
                        className={`${onSelectAppDrilldown ? 'cursor-pointer ' : ''}hover:bg-[#1F2937]/40`}
                        title={onSelectAppDrilldown ? 'Click to inspect application timeline, scenarios, and errors' : undefined}
                      >
                        <td className="px-3 py-2">
                          <span className="font-semibold text-[#22D3EE]">
                            {a.appName}
                          </span>
                        </td>
                        <td className="metric-num px-3 py-2 text-right text-[#F9FAFB]">
                          {a.peakVUs.toLocaleString()}
                        </td>
                        <td className="metric-num px-3 py-2 text-right text-[#9CA3AF]">
                          {a.samples.toLocaleString()}
                        </td>
                        <td className="metric-num px-3 py-2 text-right text-[#06B6D4]">
                          {a.throughput.toFixed(2)}
                        </td>
                        {baseLookups.length === 1 && (
                          <td className="px-3 py-2 text-right">
                            <InlineDelta cur={a.throughput} base={primaryBaseApp?.throughput} lowerIsBetter={false} />
                          </td>
                        )}
                        <td className="metric-num px-3 py-2 text-right text-[#9CA3AF]">
                          {a.avg.toLocaleString()}
                        </td>
                        <td className="metric-num px-3 py-2 text-right text-[#9CA3AF]">
                          {a.p90.toLocaleString()}
                        </td>
                        <td className="metric-num px-3 py-2 text-right font-semibold text-[#F59E0B]">
                          {a.p95.toLocaleString()}
                        </td>
                        {baseLookups.map((bl) => {
                          const bApp = bl.appMap.get(a.appName);
                          return (
                            <td key={bl.run.id} className="whitespace-nowrap px-3 py-2 text-right">
                              <InlineDelta cur={a.p95} base={bApp?.p95} lowerIsBetter={true} />
                            </td>
                          );
                        })}
                        <td className="metric-num px-3 py-2 text-right text-[#9CA3AF]">
                          {a.p99.toLocaleString()}
                        </td>
                        <td
                          className={`metric-num px-3 py-2 text-right font-semibold ${
                            a.errorPct > errorRateSlaPct && errEnabled
                              ? 'text-[#EF4444]'
                              : a.errorPct > 0
                              ? 'text-[#F59E0B]'
                              : 'text-[#10B981]'
                          }`}
                        >
                          {a.errorPct.toFixed(2)}%
                        </td>
                        <td className="px-3 py-2 text-right">
                          {apScore !== undefined ? (
                            <span className={`metric-num inline-flex rounded border px-1.5 py-0.5 text-[10px] font-semibold ${apColor}`}>
                              {apScore.toFixed(2)} {a.apdexRating ? `(${a.apdexRating})` : ''}
                            </span>
                          ) : (
                            <span className="text-[#6B7280]">—</span>
                          )}
                        </td>
                        <td className="metric-num px-3 py-2 text-right text-[#F9FAFB]">
                          {totalTx > 0 ? (rtEnabled ? `${passedTx} / ${totalTx}` : `${totalTx} Tx`) : '—'}
                        </td>
                        <td className="no-print px-3 py-2 text-right">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectApp(a.appName);
                            }}
                            className="inline-flex items-center gap-1 rounded border border-[#06B6D4]/35 bg-[#06B6D4]/10 px-2 py-0.5 text-[10.5px] font-medium text-[#22D3EE] hover:bg-[#06B6D4]/25"
                            title={`Scope entire dashboard to ${a.appName}`}
                          >
                            Scope
                            <ArrowRight className="h-2.5 w-2.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                {apps.length === 0 && (
                  <tr>
                    <td colSpan={12 + baseLookups.length + (baseLookups.length === 1 ? 1 : 0)} className="px-4 py-8 text-center text-xs text-[#9CA3AF]">
                      No application breakdown records available for this run.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Compare vs Base — Executive Comparison Sheet */}
      {viewMode === 'compare' && (
        <div className="space-y-3">
          {/* Action Strip: Copy Markdown + Export CSV */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#1F2937] bg-[#111827] px-3.5 py-2.5">
            <div>
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                <GitCompare className="h-3.5 w-3.5 text-[#06B6D4]" />
                Executive Comparison Sheet
              </h3>
              <p className="text-[11px] text-[#9CA3AF]">
                Comparing <strong className="text-[#F9FAFB]">{run.name}</strong>
                {baseLookups.length > 0
                  ? ` vs ${baseLookups.map((b) => b.tag).join(', ')}`
                  : ' (select 1–4 baselines in the top bar for side-by-side deltas)'}
              </p>
            </div>
            <div className="no-print flex items-center gap-2">
              <button
                type="button"
                onClick={async () => {
                  const pctStr = (cur: number, base?: number) => {
                    if (base === undefined || !Number.isFinite(base) || base === 0) return '—';
                    const p = ((cur - base) / Math.abs(base)) * 100;
                    return `${p > 0 ? '+' : ''}${p.toFixed(1)}%`;
                  };
                  const baseHdrs = baseLookups.map((b) => `vs ${b.tag} P95`).join(' | ');
                  const lines: string[] = [
                    `## Performance Comparison: ${run.name}`,
                    '',
                    `### Summary Scorecard`,
                    `| Metric | Current${baseLookups.length > 0 ? ` | ${baseLookups.map((b) => b.tag).join(' | ')}` : ''} |`,
                    `|---|---:${baseLookups.length > 0 ? `|${baseLookups.map(() => '---:').join('|')}` : ''}|`,
                    `| Peak VUs | ${run.summary.peakVUs.toLocaleString()}${baseLookups.map((b) => ` | ${b.run.summary.peakVUs.toLocaleString()} (${pctStr(run.summary.peakVUs, b.run.summary.peakVUs)})`).join('')} |`,
                    `| Avg TPS | ${run.summary.avgThroughputRps.toFixed(2)}${baseLookups.map((b) => ` | ${b.run.summary.avgThroughputRps.toFixed(2)} (${pctStr(run.summary.avgThroughputRps, b.run.summary.avgThroughputRps)})`).join('')} |`,
                    `| P95 (ms) | ${Math.round(run.summary.p95ResponseTimeMs).toLocaleString()}${baseLookups.map((b) => ` | ${Math.round(b.run.summary.p95ResponseTimeMs).toLocaleString()} (${pctStr(run.summary.p95ResponseTimeMs, b.run.summary.p95ResponseTimeMs)})`).join('')} |`,
                    `| Error % | ${run.summary.errorRatePct.toFixed(2)}%${baseLookups.map((b) => ` | ${b.run.summary.errorRatePct.toFixed(2)}%`).join('')} |`,
                    '',
                    `### Transactions (P95 ms)`,
                    `| Transaction | Samples | P95 (ms) | Err %${baseLookups.length > 0 ? ` | ${baseHdrs}` : ''} |`,
                    `|---|---:|---:|---:${baseLookups.length > 0 ? `|${baseLookups.map(() => '---:').join('|')}` : ''}|`,
                    ...[...appFilteredEndpoints]
                      .sort((a, b) => b.p95 - a.p95)
                      .map((ep) => {
                        const baseCols = baseLookups
                          .map((bl) => {
                            const be = bl.epMap.get(ep.endpoint);
                            return be ? ` | ${Math.round(be.p95).toLocaleString()} (${pctStr(ep.p95, be.p95)})` : ' | —';
                          })
                          .join('');
                        return `| ${ep.endpoint} | ${ep.samples.toLocaleString()} | ${Math.round(ep.p95).toLocaleString()} | ${ep.errorPct.toFixed(2)}%${baseCols} |`;
                      }),
                  ];
                  try {
                    await navigator.clipboard.writeText(lines.join('\n'));
                    setCopiedMd(true);
                    window.setTimeout(() => setCopiedMd(false), 1800);
                  } catch {
                    // ignore clipboard errors
                  }
                }}
                className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  copiedMd
                    ? 'border-[#10B981]/50 bg-[#10B981]/15 text-[#34D399]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]'
                }`}
              >
                {copiedMd ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedMd ? 'Copied Markdown' : 'Copy Markdown'}
              </button>
              <button
                type="button"
                onClick={() => {
                  const escCsv = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
                  const header = [
                    'Transaction',
                    'Scenario',
                    'Samples',
                    'Avg_ms',
                    'P95_ms',
                    'Error_Pct',
                    ...baseLookups.flatMap((b) => [`${b.tag}_P95_ms`, `${b.tag}_Delta_Pct`]),
                  ];
                  const rows = [...appFilteredEndpoints]
                    .sort((a, b) => b.p95 - a.p95)
                    .map((ep) => [
                      ep.endpoint,
                      ep.scenario || '',
                      ep.samples,
                      ep.avg,
                      ep.p95,
                      ep.errorPct,
                      ...baseLookups.flatMap((bl) => {
                        const be = bl.epMap.get(ep.endpoint);
                        const pct = be && be.p95 > 0 ? (((ep.p95 - be.p95) / be.p95) * 100).toFixed(1) : '';
                        return [be ? be.p95 : '', pct];
                      }),
                    ]);
                  const csv = [header, ...rows].map((r) => r.map(escCsv).join(',')).join('\n');
                  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `Perf-Delta_Compare_${shortBaseTag(run).replace('#', '')}.csv`;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
                className="inline-flex items-center gap-1.5 rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1 text-[11px] font-medium text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE] transition-colors"
              >
                <Download className="h-3.5 w-3.5" />
                Export CSV
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
          {/* Application Health Matrix */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden lg:col-span-7">
            <div className="flex items-center justify-between border-b border-[#1F2937] px-3.5 py-2.5">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                Application Health &amp; Baseline Matrix
              </h3>
              <span className="metric-num text-[11px] text-[#9CA3AF]">
                {apps.length} app{apps.length === 1 ? '' : 's'}
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                    <th className="px-3 py-2">Application</th>
                    <th className="px-3 py-2 text-right">Requests</th>
                    <th className="px-3 py-2 text-right">TPS</th>
                    <th className="px-3 py-2 text-right">P95 (ms)</th>
                    {baseLookups.map((bl) => (
                      <th key={bl.run.id} className="whitespace-nowrap px-3 py-2 text-right">
                        {baseLookups.length === 1 ? 'P95 Δ' : `vs ${bl.tag}`}
                      </th>
                    ))}
                    <th className="px-3 py-2 text-right">Error %</th>
                    <th className="px-3 py-2 text-right">Apdex</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1F2937]/70">
                  {apps.map((a) => {
                    return (
                      <tr key={a.appName} className="hover:bg-[#1F2937]/40">
                        <td className="px-3 py-2 font-semibold text-[#F9FAFB]">{a.appName}</td>
                        <td className="metric-num px-3 py-2 text-right text-[#9CA3AF]">
                          {a.samples.toLocaleString()}
                        </td>
                        <td className="metric-num px-3 py-2 text-right text-[#06B6D4]">
                          {a.throughput.toFixed(2)}
                        </td>
                        <td className="metric-num px-3 py-2 text-right font-semibold text-[#F9FAFB]">
                          {a.p95.toLocaleString()}
                        </td>
                        {baseLookups.map((bl) => {
                          const bApp = bl.appMap.get(a.appName);
                          return (
                            <td key={bl.run.id} className="whitespace-nowrap px-3 py-2 text-right">
                              <InlineDelta cur={a.p95} base={bApp?.p95} lowerIsBetter={true} />
                            </td>
                          );
                        })}
                        <td className="metric-num px-3 py-2 text-right text-[#10B981]">
                          {a.errorPct.toFixed(2)}%
                        </td>
                        <td className="metric-num px-3 py-2 text-right text-[#22D3EE]">
                          {a.apdexScore !== undefined ? `${a.apdexScore.toFixed(2)}` : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Current vs Baseline Scorecard */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden lg:col-span-5">
            <div className="flex items-center justify-between border-b border-[#1F2937] px-3.5 py-2.5">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                Current vs Baseline Scorecard
              </h3>
              {baseLookups.length > 1 && (
                <span className="metric-num text-[10.5px] text-[#22D3EE]">
                  {baseLookups.length} baselines
                </span>
              )}
            </div>
            {baseLookups.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#9CA3AF]">
                Select one or more <strong>Baseline Runs</strong> in the top navigation bar to compare run-over-run deltas.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                      <th className="px-3 py-2">Metric</th>
                      <th className="whitespace-nowrap px-3 py-2 text-right">Current</th>
                      {baseLookups.length === 1 ? (
                        <>
                          <th className="whitespace-nowrap px-3 py-2 text-right">
                            Base ({baseLookups[0].tag})
                          </th>
                          <th className="whitespace-nowrap px-3 py-2 text-right">Delta</th>
                        </>
                      ) : (
                        baseLookups.map((bl) => (
                          <th key={bl.run.id} className="whitespace-nowrap px-3 py-2 text-right">
                            vs {bl.tag}
                          </th>
                        ))
                      )}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1F2937]/70">
                    {[
                      {
                        label: 'Peak Virtual Users',
                        cur: run.summary.peakVUs,
                        fmt: (v: number) => `${v.toLocaleString()} VU`,
                        getBase: (b: PerformanceTestRun) => b.summary.peakVUs,
                        lowerIsBetter: false,
                      },
                      {
                        label: 'Avg Throughput',
                        cur: run.summary.avgThroughputRps,
                        fmt: (v: number) => `${v.toFixed(2)} req/s`,
                        getBase: (b: PerformanceTestRun) => b.summary.avgThroughputRps,
                        lowerIsBetter: false,
                      },
                      {
                        label: 'P95 Response Time',
                        cur: run.summary.p95ResponseTimeMs,
                        fmt: (v: number) => `${v.toLocaleString()} ms`,
                        getBase: (b: PerformanceTestRun) => b.summary.p95ResponseTimeMs,
                        lowerIsBetter: true,
                      },
                      {
                        label: 'Error Rate',
                        cur: run.summary.errorRatePct,
                        fmt: (v: number) => `${v.toFixed(2)}%`,
                        getBase: (b: PerformanceTestRun) => b.summary.errorRatePct,
                        lowerIsBetter: true,
                      },
                      {
                        label: 'Total Requests',
                        cur: run.summary.totalRequests,
                        fmt: (v: number) => v.toLocaleString(),
                        getBase: (b: PerformanceTestRun) => b.summary.totalRequests,
                        lowerIsBetter: false,
                      },
                    ].map((row) => (
                      <tr key={row.label}>
                        <td className="whitespace-nowrap px-3 py-2 font-medium text-[#F9FAFB]">
                          {row.label}
                        </td>
                        <td className="metric-num whitespace-nowrap px-3 py-2 text-right text-[#F9FAFB]">
                          {row.fmt(row.cur)}
                        </td>
                        {baseLookups.length === 1 ? (
                          <>
                            <td className="metric-num whitespace-nowrap px-3 py-2 text-right text-[#9CA3AF]">
                              {row.fmt(row.getBase(baseLookups[0].run))}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2 text-right">
                              <InlineDelta
                                cur={row.cur}
                                base={row.getBase(baseLookups[0].run)}
                                lowerIsBetter={row.lowerIsBetter}
                              />
                            </td>
                          </>
                        ) : (
                          baseLookups.map((bl) => {
                            const bv = row.getBase(bl.run);
                            return (
                              <td key={bl.run.id} className="whitespace-nowrap px-3 py-2 text-right">
                                <div className="metric-num text-[10.5px] text-[#9CA3AF]">{row.fmt(bv)}</div>
                                <InlineDelta
                                  cur={row.cur}
                                  base={bv}
                                  lowerIsBetter={row.lowerIsBetter}
                                />
                              </td>
                            );
                          })
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          </div>

          {/* Row 2: Side-by-Side Scenario Comparison */}
          {appFilteredScenarios.length > 0 && (
            <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
              <div className="flex items-center justify-between border-b border-[#1F2937] px-3.5 py-2.5">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                  Scenario P95 Comparison ({appFilteredScenarios.length})
                </h3>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                      <th className="px-3 py-2">Scenario</th>
                      <th className="px-3 py-2 text-right">Requests</th>
                      <th className="px-3 py-2 text-right">Current P95</th>
                      {baseLookups.map((bl) => (
                        <th key={bl.run.id} className="whitespace-nowrap px-3 py-2 text-right">
                          vs {bl.tag}
                        </th>
                      ))}
                      <th className="px-3 py-2 text-right">Error %</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1F2937]/70">
                    {appFilteredScenarios.map((sc) => (
                      <tr key={`${sc.appName}|${sc.scenario}`} className="hover:bg-[#1F2937]/40">
                        <td className="metric-num px-3 py-2 font-medium text-[#F9FAFB]">{sc.scenario}</td>
                        <td className="metric-num px-3 py-2 text-right text-[#9CA3AF]">
                          {sc.samples.toLocaleString()}
                        </td>
                        <td className="metric-num px-3 py-2 text-right font-semibold text-[#F59E0B]">
                          {sc.p95.toLocaleString()} ms
                        </td>
                        {baseLookups.map((bl) => {
                          const bSc = bl.scMap.get(`${sc.appName}|${sc.scenario}`);
                          return (
                            <td key={bl.run.id} className="whitespace-nowrap px-3 py-2 text-right">
                              {bSc && (
                                <span className="metric-num mr-1.5 text-[10.5px] text-[#9CA3AF]">
                                  {Math.round(bSc.p95).toLocaleString()}
                                </span>
                              )}
                              <InlineDelta cur={sc.p95} base={bSc?.p95} lowerIsBetter={true} />
                            </td>
                          );
                        })}
                        <td
                          className={`metric-num px-3 py-2 text-right font-semibold ${
                            sc.errorPct > 0 ? 'text-[#EF4444]' : 'text-[#10B981]'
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

          {/* Row 3: Side-by-Side Transaction Comparison */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-3.5 py-2.5">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                Transaction P95 Comparison ({filteredEndpoints.length})
              </h3>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#6B7280]" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter transactions..."
                  className="w-52 rounded-md border border-[#1F2937] bg-[#0B0F19] py-1 pl-8 pr-2.5 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                    <th className="px-3 py-2">Transaction</th>
                    <th className="px-3 py-2 text-right">Samples</th>
                    <th className="px-3 py-2 text-right">Current P95</th>
                    {baseLookups.map((bl) => (
                      <th key={bl.run.id} className="whitespace-nowrap px-3 py-2 text-right">
                        vs {bl.tag}
                      </th>
                    ))}
                    <th className="px-3 py-2 text-right">Error %</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1F2937]/70">
                  {filteredEndpoints.map((ep) => (
                    <tr
                      key={`cmp-${ep.appName || ''}-${ep.scenario || ''}-${ep.endpoint}`}
                      onClick={() => onSelectTransaction?.(ep)}
                      className={`hover:bg-[#1F2937]/40 ${onSelectTransaction ? 'cursor-pointer' : ''}`}
                      title={onSelectTransaction ? 'Click to open transaction timeline drilldown' : undefined}
                    >
                      <td className="metric-num max-w-[300px] truncate px-3 py-2 font-medium text-[#F9FAFB]">
                        {ep.endpoint}
                      </td>
                      <td className="metric-num px-3 py-2 text-right text-[#9CA3AF]">
                        {ep.samples.toLocaleString()}
                      </td>
                      <td className="metric-num px-3 py-2 text-right font-semibold text-[#F59E0B]">
                        {ep.p95.toLocaleString()} ms
                      </td>
                      {baseLookups.map((bl) => {
                        const bEp = bl.epMap.get(ep.endpoint);
                        return (
                          <td key={bl.run.id} className="whitespace-nowrap px-3 py-2 text-right">
                            {bEp && (
                              <span className="metric-num mr-1.5 text-[10.5px] text-[#9CA3AF]">
                                {Math.round(bEp.p95).toLocaleString()}
                              </span>
                            )}
                            <InlineDelta cur={ep.p95} base={bEp?.p95} lowerIsBetter={true} />
                          </td>
                        );
                      })}
                      <td
                        className={`metric-num px-3 py-2 text-right font-semibold ${
                          ep.errorPct > 0 ? 'text-[#EF4444]' : 'text-[#10B981]'
                        }`}
                      >
                        {ep.errorPct.toFixed(2)}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Main Content Grid (Split / Transactions / Errors) */}
      {(viewMode === 'split' || viewMode === 'endpoints' || viewMode === 'errors') && (
        <div className="space-y-3">
          {/* Transaction P95 Comparison Bar Chart (Top 12 Slowest) */}
          {viewMode === 'endpoints' && filteredEndpoints.length > 0 && (
            <div
              ref={txBarChartRef}
              className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-3.5 py-2">
                <div className="flex items-center gap-2">
                  <BarChart3 className="h-3.5 w-3.5 text-[#06B6D4]" />
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                    Top {Math.min(12, filteredEndpoints.length)} Slowest Transactions — P95 Comparison (ms)
                  </h3>
                </div>
                <div className="no-print flex items-center gap-2">
                  {showTxChart && (
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await copyChartContainerAsPng(
                          txBarChartRef.current,
                          'Transaction P95 Comparison',
                          theme
                        );
                        if (res === 'copied' || res === 'downloaded') {
                          setBarCopyState(res);
                          window.setTimeout(() => setBarCopyState('idle'), 1800);
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10px] font-medium text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
                    >
                      {barCopyState === 'idle' ? (
                        <>
                          <Camera className="h-3 w-3" />
                          PNG
                        </>
                      ) : (
                        <>
                          <Check className="h-3 w-3 text-[#10B981]" />
                          {barCopyState === 'copied' ? 'Copied' : 'Saved'}
                        </>
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setShowTxChart((v) => !v)}
                    className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10px] font-medium text-[#9CA3AF] hover:text-[#F9FAFB]"
                  >
                    {showTxChart ? 'Hide Chart' : 'Show Chart'}
                  </button>
                </div>
              </div>
              {showTxChart && (() => {
                const top12 = [...filteredEndpoints]
                  .sort((a, b) => b.p95 - a.p95)
                  .slice(0, 12)
                  .map((ep) => {
                    const row: Record<string, string | number> = {
                      name: ep.endpoint.length > 34 ? `${ep.endpoint.slice(0, 32)}…` : ep.endpoint,
                      fullName: ep.endpoint,
                      current: Math.round(ep.p95),
                    };
                    baseLookups.forEach((bl, idx) => {
                      const bEp = bl.epMap.get(ep.endpoint);
                      if (bEp) row[`base_${idx}`] = Math.round(bEp.p95);
                    });
                    return row;
                  });
                const chartH = Math.max(220, top12.length * (baseLookups.length > 1 ? 34 : 28));
                return (
                  <div className="p-3" style={{ height: chartH }}>
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={top12}
                        layout="vertical"
                        margin={{ top: 4, right: 24, left: 10, bottom: 4 }}
                      >
                        <CartesianGrid
                          stroke={isLight ? '#E2E8F0' : '#1F2937'}
                          strokeDasharray="3 3"
                          horizontal={false}
                        />
                        <XAxis
                          type="number"
                          tick={{ fill: isLight ? '#64748B' : '#9CA3AF', fontSize: 10, fontFamily: 'JetBrains Mono' }}
                          axisLine={false}
                          tickLine={false}
                        />
                        <YAxis
                          type="category"
                          dataKey="name"
                          width={215}
                          tick={{ fill: isLight ? '#334155' : '#D1D5DB', fontSize: 10, fontFamily: 'JetBrains Mono' }}
                          axisLine={false}
                          tickLine={false}
                        />
                        <Tooltip
                          cursor={{ fill: isLight ? 'rgba(15,23,42,0.04)' : 'rgba(255,255,255,0.04)' }}
                          contentStyle={{
                            backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                            borderColor: isLight ? '#CBD5E1' : '#374151',
                            fontSize: 11,
                            borderRadius: 6,
                          }}
                          formatter={(val: number, name: string) => [`${Number(val).toLocaleString()} ms`, name]}
                        />
                        {rtEnabled && (
                          <ReferenceLine
                            x={run.sla.p95Ms}
                            stroke="#EF4444"
                            strokeDasharray="4 4"
                            strokeWidth={1.5}
                          />
                        )}
                        <Bar dataKey="current" name={`Current (${shortBaseTag(run)})`} fill="#F59E0B" radius={[0, 3, 3, 0]} isAnimationActive={false} />
                        {baseLookups.map((bl, idx) => (
                          <Bar
                            key={bl.run.id}
                            dataKey={`base_${idx}`}
                            name={bl.tag}
                            fill={COMPARE_BAR_COLORS[idx % COMPARE_BAR_COLORS.length]}
                            radius={[0, 3, 3, 0]}
                            isAnimationActive={false}
                          />
                        ))}
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                );
              })()}
            </div>
          )}

        <div
          className={`grid grid-cols-1 gap-3 ${
            viewMode === 'split' ? 'xl:grid-cols-12' : ''
          }`}
        >
          {/* Transaction Breakdown Table */}
          {viewMode !== 'errors' && (
            <div
              className={`rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden ${
                viewMode === 'split' ? 'xl:col-span-8' : ''
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-3.5 py-2.5">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                  Transaction Breakdown
                </h3>
                <div className="flex items-center gap-2.5">
                  <span className="metric-num text-[11px] text-[#9CA3AF]">
                    Showing {filteredEndpoints.length} of {appFilteredEndpoints.length} endpoints
                  </span>
                  <button
                    type="button"
                    disabled={filteredEndpoints.length === 0}
                    onClick={() => {
                      if (filteredEndpoints.length === 0) return;
                      exportTransactionBreakdownToExcel({
                        run,
                        endpoints: filteredEndpoints,
                        totalEndpointsCount: appFilteredEndpoints.length,
                        baseLookups,
                        rtEnabled,
                        errEnabled,
                        errorRateSlaPct,
                      });
                      setExportedExcel(true);
                      window.setTimeout(() => setExportedExcel(false), 1800);
                    }}
                    title="Export current Transaction Breakdown (with formatting, SLA highlights & baseline deltas) to Excel (.xlsx)"
                    className={`no-print inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10.5px] font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                      exportedExcel
                        ? 'border-[#10B981]/50 bg-[#10B981]/15 text-[#34D399]'
                        : 'border-[#1F2937] bg-[#0B0F19] text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]'
                    }`}
                  >
                    {exportedExcel ? (
                      <>
                        <Check className="h-3 w-3 text-[#10B981]" />
                        Exported
                      </>
                    ) : (
                      <>
                        <FileSpreadsheet className="h-3 w-3 text-[#10B981]" />
                        Excel
                      </>
                    )}
                  </button>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                      {columns.map((col) => (
                        <th
                          key={col.key}
                          onClick={() => handleSort(col.key)}
                          className={`cursor-pointer select-none whitespace-nowrap px-3 py-2 hover:text-[#F9FAFB] ${
                            col.align === 'right' ? 'text-right' : 'text-left'
                          }`}
                        >
                          <span
                            className={`inline-flex items-center gap-1 ${
                              col.align === 'right' ? 'justify-end' : 'justify-start'
                            }`}
                          >
                            {col.label}
                            {renderSortIcon(col.key)}
                          </span>
                        </th>
                      ))}
                      {baseLookups.map((bl) => (
                        <th key={bl.run.id} className="whitespace-nowrap px-3 py-2 text-right">
                          {baseLookups.length === 1 ? 'P95 Δ' : `vs ${bl.tag}`}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1F2937]/70">
                    {filteredEndpoints.map((ep) => {
                      const p95Breach =
                        ep.rtBreached !== undefined
                          ? ep.rtBreached
                          : rtEnabled && ep.p95 > ep.slaP95Ms;
                      const errBreach =
                        ep.errorBreached !== undefined
                          ? ep.errorBreached
                          : errEnabled && ep.errorPct > errorRateSlaPct;
                      const rowBreach = p95Breach || errBreach;

                      return (
                        <tr
                          key={`${ep.appName || ''}-${ep.scenario || ''}-${ep.endpoint}`}
                          onClick={() => onSelectTransaction?.(ep)}
                          className={`transition-colors ${onSelectTransaction ? 'cursor-pointer' : ''} ${
                            rowBreach
                              ? 'bg-[#EF4444]/[0.08] hover:bg-[#EF4444]/[0.14]'
                              : 'hover:bg-[#1F2937]/40'
                          }`}
                          title={onSelectTransaction ? 'Click to open transaction timeline drilldown' : undefined}
                        >
                          <td
                            className={`metric-num max-w-[280px] truncate px-3 py-2 font-medium text-[#F9FAFB] ${
                              rowBreach ? 'border-l-2 border-[#EF4444]' : ''
                            }`}
                            title={ep.scenario ? `${ep.endpoint} [${ep.scenario}]` : ep.endpoint}
                          >
                            {ep.endpoint}
                          </td>
                          <td className="metric-num whitespace-nowrap px-3 py-2 text-right text-[#9CA3AF]">
                            {ep.samples.toLocaleString()}
                          </td>
                          <td className="metric-num whitespace-nowrap px-3 py-2 text-right text-[#F9FAFB]">
                            {ep.avg.toLocaleString()}
                          </td>
                          <td className="metric-num whitespace-nowrap px-3 py-2 text-right text-[#9CA3AF]">
                            {ep.p90.toLocaleString()}
                          </td>
                          <td
                            className={`metric-num whitespace-nowrap px-3 py-2 text-right font-semibold ${
                              p95Breach ? 'text-[#EF4444]' : 'text-[#F59E0B]'
                            }`}
                          >
                            {ep.p95.toLocaleString()}
                          </td>
                          <td className="metric-num whitespace-nowrap px-3 py-2 text-right text-[#9CA3AF]">
                            {ep.p99.toLocaleString()}
                          </td>
                          <td className="metric-num whitespace-nowrap px-3 py-2 text-right text-[#9CA3AF]">
                            {ep.max.toLocaleString()}
                          </td>
                          <td className="metric-num whitespace-nowrap px-3 py-2 text-right text-[#06B6D4]">
                            {ep.throughput.toFixed(1)}
                          </td>
                          <td
                            className={`metric-num whitespace-nowrap px-3 py-2 text-right font-semibold ${
                              errBreach
                                ? 'text-[#EF4444]'
                                : ep.errorPct > 0
                                ? 'text-[#F59E0B]'
                                : 'text-[#10B981]'
                            }`}
                          >
                            {ep.errorPct.toFixed(2)}%
                          </td>
                          {baseLookups.map((bl) => {
                            const bEp = bl.epMap.get(ep.endpoint);
                            return (
                              <td
                                key={bl.run.id}
                                className="whitespace-nowrap px-3 py-2 text-right"
                                title={bEp ? `${bl.tag}: ${bEp.p95.toLocaleString()} ms` : undefined}
                              >
                                <InlineDelta cur={ep.p95} base={bEp?.p95} lowerIsBetter={true} />
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                    {filteredEndpoints.length === 0 && (
                      <tr>
                        <td
                          colSpan={9 + baseLookups.length}
                          className="px-4 py-8 text-center text-xs text-[#9CA3AF]"
                        >
                          No transactions match the current filter.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Error Analysis Panel */}
          {viewMode !== 'endpoints' && (
            <div
              className={`flex flex-col gap-3 ${
                viewMode === 'split' ? 'xl:col-span-4' : ''
              }`}
            >
              {/* Grouped HTTP Status Codes */}
              <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-3.5">
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                    <AlertOctagon className="h-3.5 w-3.5 text-[#EF4444]" />
                    HTTP Error Codes
                  </h3>
                  <span className="metric-num text-[11px] text-[#9CA3AF]">
                    {totalErrorCount.toLocaleString()} total
                  </span>
                </div>

                {httpErrors.length === 0 ? (
                  <div className="rounded border border-[#10B981]/30 bg-[#10B981]/10 px-3 py-4 text-center text-xs text-[#10B981]">
                    Zero HTTP errors recorded in this run.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {httpErrors.map((err) => (
                      <div key={`${err.code}-${err.label}`} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="metric-num rounded bg-[#EF4444]/15 border border-[#EF4444]/30 px-1.5 py-0.5 text-[11px] font-semibold text-[#EF4444]">
                              {err.code}
                            </span>
                            <span className="truncate text-[#F9FAFB]">{err.label}</span>
                          </div>
                          <span className="metric-num whitespace-nowrap text-[11px] text-[#9CA3AF]">
                            <strong className="text-[#F9FAFB]">
                              {err.count.toLocaleString()}
                            </strong>{' '}
                            ({err.percentage.toFixed(1)}%)
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#1F2937]">
                          <div
                            className="h-full rounded-full bg-[#EF4444]"
                            style={{ width: `${Math.max(4, err.percentage)}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Top Assertion Failures */}
              <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-3.5 flex-1">
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                    <ShieldAlert className="h-3.5 w-3.5 text-[#F59E0B]" />
                    Top Assertion Failures
                  </h3>
                  <span className="metric-num text-[11px] text-[#9CA3AF]">
                    {assertionFailures.length} rules
                  </span>
                </div>

                {assertionFailures.length === 0 ? (
                  <div className="rounded border border-[#10B981]/30 bg-[#10B981]/10 px-3 py-4 text-center text-xs text-[#10B981]">
                    All response assertions passed.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {assertionFailures.map((af) => (
                      <div
                        key={af.id}
                        className="rounded-md border border-[#1F2937] bg-[#0B0F19]/70 p-2.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <p className="text-xs font-medium leading-snug text-[#F9FAFB]">
                            {af.assertion}
                          </p>
                          <span
                            className={`metric-num shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                              af.severity === 'critical'
                                ? 'bg-[#EF4444]/15 text-[#EF4444]'
                                : 'bg-[#F59E0B]/15 text-[#F59E0B]'
                            }`}
                          >
                            {af.count.toLocaleString()}x
                          </span>
                        </div>
                        <div className="mt-1.5 metric-num truncate text-[11px] text-[#9CA3AF]">
                          {af.endpoint}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
        </div>
      )}
    </section>
  );
};
