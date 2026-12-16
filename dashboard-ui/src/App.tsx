/**
 * Root Application Shell (`dashboard-ui/src/App.tsx`)
 *
 * Coordinates all client-side state for Perf-Delta Live:
 *  - Run loading from `/api/runs` (with static `/vault-runs.json` & mock fallback)
 *  - Multi-Select Include/Exclude Global Scope (`applyGlobalScope` recalculates KPIs,
 *    Apdex, tables, and errors in 0ms; fetches filtered DuckDB `/timeseries` on demand)
 *  - Grafana-style URL State Sync (`?run=&base=&tab=&apps=&scenarios=&endpoints=`)
 *    and 1-click Read-Only Share Link generation
 *  - Admin authentication hydration (`/api/auth/status`) and role-gated views
 *  - Pure-TS offline Static HTML report export (`exportStaticHtmlReport`)
 */
import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertOctagon, ArrowRight, Flame, Loader2, Sparkles } from 'lucide-react';
import { MOCK_TEST_RUNS } from './data/mockPerformanceData';
import {
  PerformanceTestRun,
  TelemetryPoint,
  VaultExportPayload,
} from './types/performance';
import { MAX_BASELINES, TopNavBar } from './components/TopNavBar';
import { DashboardTab, SideNav } from './components/SideNav';
import { GlobalFilterBar } from './components/GlobalFilterBar';
import { EMPTY_MULTI_FILTER, MultiFilterState } from './components/MultiSelectFilter';
import { AiSummaryPayload, ExecutiveSummaryBanner } from './components/ExecutiveSummaryBanner';
import { KpiSummaryRow } from './components/KpiSummaryRow';
import { TelemetryChartsRow } from './components/TelemetryChartsRow';
import { EndpointAndErrorsSection } from './components/EndpointAndErrorsSection';
import { LoginModal } from './components/LoginModal';
import { ErrorBoundary } from './components/ErrorBoundary';
import { GlobalTooltipLayer } from './components/GlobalTooltipLayer';
import type { DrilldownTarget } from './components/TransactionDrilldownDrawer';
import { computeFallbackApdex } from './utils/executiveSummary';
import {
  ChartObservationPayload,
  SavedDiagnosticChart,
  readOfflineReportPayload,
} from './utils/offlineData';
import {
  DarkThemePresetId,
  LightThemePresetId,
  normalizeDarkThemePreset,
  normalizeLightThemePreset,
} from './utils/themes';

const ErrorsDiagnosticsView = lazy(() =>
  import('./components/ErrorsDiagnosticsView').then((m) => ({ default: m.ErrorsDiagnosticsView }))
);
const GlossaryView = lazy(() =>
  import('./components/GlossaryView').then((m) => ({ default: m.GlossaryView }))
);
const TrendsView = lazy(() =>
  import('./components/TrendsView').then((m) => ({ default: m.TrendsView }))
);
const RegisterRunView = lazy(() =>
  import('./components/RegisterRunView').then((m) => ({ default: m.RegisterRunView }))
);
const DatabaseExplorerView = lazy(() =>
  import('./components/DatabaseExplorerView').then((m) => ({ default: m.DatabaseExplorerView }))
);
const ConfluencePublishModal = lazy(() =>
  import('./components/ConfluencePublishModal').then((m) => ({ default: m.ConfluencePublishModal }))
);
const EmailReportModal = lazy(() =>
  import('./components/EmailReportModal').then((m) => ({ default: m.EmailReportModal }))
);
const AiChatDrawer = lazy(() =>
  import('./components/AiChatDrawer').then((m) => ({ default: m.AiChatDrawer }))
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const TransactionDrilldownDrawer = lazy(() =>
  import('./components/TransactionDrilldownDrawer').then((m) => ({
    default: m.TransactionDrilldownDrawer,
  }))
);
const DiagnosticChartsView = lazy(() =>
  import('./components/DiagnosticChartsView').then((m) => ({
    default: m.DiagnosticChartsView,
  }))
);
const CustomChartsView = lazy(() =>
  import('./components/CustomChartsView').then((m) => ({
    default: m.CustomChartsView,
  }))
);
const ChartStudioView = lazy(() =>
  import('./components/ChartStudioView').then((m) => ({
    default: m.ChartStudioView,
  }))
);

function matchesMultiFilter(val: string | undefined, filter: MultiFilterState): boolean {
  if (filter.values.length === 0) return true;
  const s = val || '';
  const hit = filter.values.includes(s);
  return filter.mode === 'include' ? hit : !hit;
}

function applyGlobalScope(
  run: PerformanceTestRun,
  appFilter: MultiFilterState,
  scenFilter: MultiFilterState,
  epFilter: MultiFilterState,
  overrideTimeSeries?: TelemetryPoint[] | null
): PerformanceTestRun {
  const hasFilter =
    appFilter.values.length > 0 ||
    scenFilter.values.length > 0 ||
    epFilter.values.length > 0;
  if (!hasFilter) return run;

  const filteredEndpoints = run.endpoints.filter(
    (ep) =>
      matchesMultiFilter(ep.appName, appFilter) &&
      matchesMultiFilter(ep.scenario, scenFilter) &&
      matchesMultiFilter(ep.endpoint, epFilter)
  );

  const filteredScenarios = (run.scenarios || []).filter((sc) => {
    if (!matchesMultiFilter(sc.appName, appFilter)) return false;
    if (!matchesMultiFilter(sc.scenario, scenFilter)) return false;
    if (epFilter.values.length > 0) {
      return filteredEndpoints.some((e) => e.scenario === sc.scenario && e.appName === sc.appName);
    }
    return true;
  });

  const filteredApps = (run.apps || []).filter((a) => matchesMultiFilter(a.appName, appFilter));

  const filteredErrorDetails = (run.errorDetails || []).filter(
    (d) =>
      matchesMultiFilter(d.appName, appFilter) &&
      matchesMultiFilter(d.scenario, scenFilter) &&
      matchesMultiFilter(d.endpoint, epFilter)
  );

  const codeMap = new Map<string, { code: string; label: string; count: number }>();
  const afMap = new Map<string, { assertion: string; endpoint: string; count: number }>();
  for (const d of filteredErrorDetails) {
    const c = codeMap.get(d.responseCode) || {
      code: d.responseCode,
      label: d.responseMessage,
      count: 0,
    };
    c.count += d.count;
    codeMap.set(d.responseCode, c);

    const fm = d.failureMessage || d.responseMessage || 'Request Failed';
    const a = afMap.get(fm) || { assertion: fm, endpoint: d.endpoint, count: 0 };
    a.count += d.count;
    afMap.set(fm, a);
  }
  const errArr = [...codeMap.values()].sort((a, b) => b.count - a.count);
  const errTot = Math.max(errArr.reduce((acc, x) => acc + x.count, 0), 1);
  const filteredHttpErrors = errArr.map((x) => ({
    ...x,
    percentage: Number(((x.count / errTot) * 100).toFixed(1)),
  }));
  const filteredAssertions = [...afMap.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 10)
    .map((x, idx) => ({
      id: `scoped-assert-${idx + 1}`,
      assertion: x.assertion,
      endpoint: x.endpoint,
      count: x.count,
      severity: x.count >= 20 ? ('critical' as const) : ('warning' as const),
    }));

  const durSecs = Math.max(run.durationMinutes * 60, 1);
  const totalRequests = filteredEndpoints.reduce((acc, ep) => acc + ep.samples, 0);
  const failedRequests = filteredEndpoints.reduce(
    (acc, ep) => acc + Math.round((ep.errorPct / 100) * ep.samples),
    0
  );
  const avgThroughputRps = Number((totalRequests / durSecs).toFixed(2));
  const errorRatePct = Number(((failedRequests / Math.max(totalRequests, 1)) * 100).toFixed(2));

  let p95ResponseTimeMs = run.summary.p95ResponseTimeMs;
  if (filteredEndpoints.length === 1) {
    p95ResponseTimeMs = Math.round(filteredEndpoints[0].p95);
  } else if (filteredEndpoints.length > 1 && totalRequests > 0) {
    const weighted = filteredEndpoints.reduce((acc, ep) => acc + ep.p95 * ep.samples, 0);
    p95ResponseTimeMs = Math.round(weighted / totalRequests);
  } else if (filteredEndpoints.length === 0) {
    p95ResponseTimeMs = 0;
  }

  const ts = overrideTimeSeries && overrideTimeSeries.length > 0 ? overrideTimeSeries : run.timeSeries;
  const peakVUs =
    overrideTimeSeries && overrideTimeSeries.length > 0
      ? Math.max(...overrideTimeSeries.map((p) => p.vus))
      : run.summary.peakVUs;

  const scopedBase: PerformanceTestRun = {
    ...run,
    apps: filteredApps,
    scenarios: filteredScenarios,
    endpoints: filteredEndpoints,
    httpErrors: run.errorDetails ? filteredHttpErrors : run.httpErrors,
    assertionFailures: run.errorDetails ? filteredAssertions : run.assertionFailures,
    errorDetails: filteredErrorDetails,
    timeSeries: ts,
    summary: {
      ...run.summary,
      peakVUs,
      totalRequests,
      failedRequests,
      avgThroughputRps,
      p95ResponseTimeMs,
      errorRatePct,
    },
    apdex: undefined,
  };
  scopedBase.apdex = computeFallbackApdex(scopedBase);
  return scopedBase;
}

function describeScope(
  appFilter: MultiFilterState,
  scenFilter: MultiFilterState,
  epFilter: MultiFilterState
): string {
  const parts: string[] = [];
  if (appFilter.values.length > 0) {
    parts.push(`${appFilter.mode === 'exclude' ? 'Excl' : 'Apps'}: ${appFilter.values.join(', ')}`);
  }
  if (scenFilter.values.length > 0) {
    parts.push(`${scenFilter.mode === 'exclude' ? 'Excl Scenarios' : 'Scenarios'}: ${scenFilter.values.join(', ')}`);
  }
  if (epFilter.values.length > 0) {
    parts.push(`${epFilter.mode === 'exclude' ? 'Excl Tx' : 'Tx'}: ${epFilter.values.slice(0, 3).join(', ')}${epFilter.values.length > 3 ? ` (+${epFilter.values.length - 3})` : ''}`);
  }
  return parts.length > 0 ? parts.join(' | ') : 'ALL';
}

const SHAREABLE_TABS: DashboardTab[] = [
  'overview',
  'applications',
  'scenarios',
  'transactions',
  'compare',
  'trends',
  'errors',
  'custom-charts',
  'glossary',
];

function parseFilterParam(params: URLSearchParams, modeKey: string, valKey: string): MultiFilterState {
  const rawVals = params.get(valKey);
  if (!rawVals) return EMPTY_MULTI_FILTER;
  const mode = params.get(modeKey) === 'exclude' ? 'exclude' : 'include';
  try {
    const parsed = JSON.parse(rawVals);
    if (Array.isArray(parsed)) {
      return { mode, values: parsed.map(String).filter(Boolean) };
    }
  } catch {
    // support comma-separated fallback
  }
  const values = rawVals
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return values.length > 0 ? { mode, values } : EMPTY_MULTI_FILTER;
}

function matchRunByParam(allRuns: PerformanceTestRun[], param: string | null): string | null {
  if (!param) return null;
  const exact = allRuns.find((r) => r.id === param);
  if (exact) return exact.id;
  const bySuffix = allRuns.find((r) => r.id.endsWith(`-${param}`));
  return bySuffix ? bySuffix.id : null;
}

function readInitialUrlState() {
  try {
    const params = new URLSearchParams(window.location.search);
    const tabParam = params.get('tab') as DashboardTab | null;
    return {
      run: params.get('run'),
      base: params.get('base'),
      tab: tabParam && SHAREABLE_TABS.includes(tabParam) ? tabParam : ('overview' as DashboardTab),
      appFilter: parseFilterParam(params, 'appMode', 'apps'),
      scenarioFilter: parseFilterParam(params, 'scenMode', 'scenarios'),
      endpointFilter: parseFilterParam(params, 'epMode', 'endpoints'),
    };
  } catch {
    return {
      run: null,
      base: null,
      tab: 'overview' as DashboardTab,
      appFilter: EMPTY_MULTI_FILTER,
      scenarioFilter: EMPTY_MULTI_FILTER,
      endpointFilter: EMPTY_MULTI_FILTER,
    };
  }
}

export const App: React.FC = () => {
  const offlineData = useMemo(() => readOfflineReportPayload(), []);
  const isOffline = Boolean(offlineData);

  // Hydrate initial state from URL query params once on mount (or embedded offline payload).
  // `skipNextRunResetRef` prevents the initial `selectedRunId` assignment from wiping
  // URL-hydrated global filters when a user opens a shared filtered link.
  const initialUrlRef = useRef(readInitialUrlState());
  const skipNextRunResetRef = useRef(true);
  const runsLoadedRef = useRef(isOffline);

  const [runs, setRuns] = useState<PerformanceTestRun[]>(
    offlineData?.runs && offlineData.runs.length > 0 ? offlineData.runs : MOCK_TEST_RUNS
  );
  const [selectedRunId, setSelectedRunId] = useState<string>(
    offlineData?.selectedRunId || MOCK_TEST_RUNS[0].id
  );
  const [baselineRunIds, setBaselineRunIds] = useState<string[]>(
    offlineData?.baselineRunIds || []
  );
  const [appFilter, setAppFilter] = useState<MultiFilterState>(
    offlineData?.scope?.appFilter || initialUrlRef.current.appFilter
  );
  const [scenarioFilter, setScenarioFilter] = useState<MultiFilterState>(
    offlineData?.scope?.scenarioFilter || initialUrlRef.current.scenarioFilter
  );
  const [endpointFilter, setEndpointFilter] = useState<MultiFilterState>(
    offlineData?.scope?.endpointFilter || initialUrlRef.current.endpointFilter
  );
  const [scopedTimeSeries, setScopedTimeSeries] = useState<TelemetryPoint[] | null>(
    offlineData?.scopedTimeSeries ?? null
  );
  const [scopedBaseTimeSeriesMap, setScopedBaseTimeSeriesMap] = useState<
    Record<string, TelemetryPoint[]>
  >(offlineData?.scopedBaseTimeSeriesMap ?? {});
  const [activeTab, setActiveTab] = useState<DashboardTab>(
    isOffline ? 'overview' : initialUrlRef.current.tab
  );
  const [visitedDiagnostics, setVisitedDiagnostics] = useState<boolean>(
    !isOffline && initialUrlRef.current.tab === 'diagnostics'
  );
  const [visitedChartStudio, setVisitedChartStudio] = useState<boolean>(
    !isOffline && initialUrlRef.current.tab === 'chart-studio'
  );
  useEffect(() => {
    if (activeTab === 'diagnostics') setVisitedDiagnostics(true);
    if (activeTab === 'chart-studio') setVisitedChartStudio(true);
  }, [activeTab]);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('perf-delta-sidebar-collapsed') === 'true';
    } catch {
      return false;
    }
  });
  const [apiMode, setApiMode] = useState<'live-duckdb-agg' | 'live-duckdb' | 'cached-json' | 'mock-only'>(
    isOffline ? 'cached-json' : 'mock-only'
  );
  const [isAdmin, setIsAdmin] = useState<boolean>(false);
  const [adminUsername, setAdminUsername] = useState<string | null>(null);
  const [setupRequired, setSetupRequired] = useState<boolean>(false);
  const [loginModalOpen, setLoginModalOpen] = useState<boolean>(false);
  const [confluenceModalOpen, setConfluenceModalOpen] = useState<boolean>(false);
  const [emailModalOpen, setEmailModalOpen] = useState<boolean>(false);
  const [aiChatbotEnabled, setAiChatbotEnabled] = useState<boolean>(false);
  const [aiChatbotAllowViewers, setAiChatbotAllowViewers] = useState<boolean>(false);
  const [aiChatOpen, setAiChatOpen] = useState<boolean>(false);
  const [activeAiSummary, setActiveAiSummary] = useState<AiSummaryPayload | null>(
    offlineData?.aiSummary?.payload ?? null
  );
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    if (offlineData?.theme === 'light' || offlineData?.theme === 'dark') {
      return offlineData.theme;
    }
    try {
      const saved = window.localStorage.getItem('perf-delta-ui-theme');
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      // ignore storage errors
    }
    return 'dark';
  });
  const [darkThemePreset, setDarkThemePreset] = useState<DarkThemePresetId>(() => {
    if (offlineData?.darkThemePreset) return normalizeDarkThemePreset(offlineData.darkThemePreset);
    if (offlineData?.theme === 'dark' && offlineData?.themePreset) {
      return normalizeDarkThemePreset(offlineData.themePreset);
    }
    try {
      const saved = window.localStorage.getItem('perf-delta-ui-dark-preset');
      if (saved) return normalizeDarkThemePreset(saved);
    } catch {
      // ignore storage errors
    }
    return 'cyber-slate';
  });
  const [lightThemePreset, setLightThemePreset] = useState<LightThemePresetId>(() => {
    if (offlineData?.lightThemePreset) return normalizeLightThemePreset(offlineData.lightThemePreset);
    if (offlineData?.theme === 'light' && offlineData?.themePreset) {
      return normalizeLightThemePreset(offlineData.themePreset);
    }
    try {
      const saved = window.localStorage.getItem('perf-delta-ui-light-preset');
      if (saved) return normalizeLightThemePreset(saved);
    } catch {
      // ignore storage errors
    }
    return 'soft-slate';
  });
  const activeThemePreset = theme === 'dark' ? darkThemePreset : lightThemePreset;

  const [drilldownStack, setDrilldownStack] = useState<DrilldownTarget[]>([]);
  const activeDrilldown = drilldownStack.length > 0 ? drilldownStack[drilldownStack.length - 1] : null;
  const openDrilldown = (t: DrilldownTarget) => setDrilldownStack([t]);
  const pushDrilldown = (t: DrilldownTarget) => setDrilldownStack((prev) => [...prev, t]);
  const popDrilldown = () => setDrilldownStack((prev) => prev.slice(0, -1));
  const closeDrilldown = () => setDrilldownStack([]);
  const [customCharts, setCustomCharts] = useState<SavedDiagnosticChart[]>(
    offlineData?.diagnostics?.charts ?? []
  );
  const [showCustomChartsInReport, setShowCustomChartsInReport] = useState<boolean>(
    Boolean(offlineData?.diagnostics?.enabled)
  );
  const [editingStudioChart, setEditingStudioChart] = useState<SavedDiagnosticChart | null>(null);

  useEffect(() => {
    setDrilldownStack([]);
  }, [selectedRunId]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.setAttribute('data-theme-preset', activeThemePreset);
    try {
      window.localStorage.setItem('perf-delta-ui-theme', theme);
      window.localStorage.setItem('perf-delta-ui-dark-preset', darkThemePreset);
      window.localStorage.setItem('perf-delta-ui-light-preset', lightThemePreset);
    } catch {
      // ignore storage errors
    }
  }, [theme, activeThemePreset, darkThemePreset, lightThemePreset]);

  useEffect(() => {
    try {
      window.localStorage.setItem('perf-delta-sidebar-collapsed', String(sidebarCollapsed));
    } catch {
      // ignore storage errors
    }
  }, [sidebarCollapsed]);

  const applyInitialSelection = useCallback((loadedVaultRuns: PerformanceTestRun[]) => {
    const urlInit = initialUrlRef.current;
    const matchedRun = matchRunByParam(loadedVaultRuns, urlInit.run);
    const chosenRun = matchedRun || loadedVaultRuns[0].id;
    skipNextRunResetRef.current = true;
    setSelectedRunId(chosenRun);

    if (urlInit.base === 'none') {
      setBaselineRunIds([]);
    } else if (urlInit.base) {
      const matchedBases = [
        ...new Set(
          urlInit.base
            .split(',')
            .map((part) => matchRunByParam(loadedVaultRuns, part.trim()))
            .filter((id): id is string => Boolean(id) && id !== chosenRun)
        ),
      ].slice(0, MAX_BASELINES);
      if (matchedBases.length > 0) {
        setBaselineRunIds(matchedBases);
      } else if (loadedVaultRuns.length > 1) {
        const fallbackBase = loadedVaultRuns.find((r) => r.id !== chosenRun)?.id;
        setBaselineRunIds(fallbackBase ? [fallbackBase] : []);
      }
    } else if (loadedVaultRuns.length > 1) {
      const fallbackBase = loadedVaultRuns.find((r) => r.id !== chosenRun)?.id;
      setBaselineRunIds(fallbackBase ? [fallbackBase] : []);
    }
    runsLoadedRef.current = true;
  }, []);

  const loadVaultRuns = useCallback(async (preserveSelection = false) => {
    try {
      const apiRes = await fetch('/api/runs');
      if (apiRes.ok) {
        const payload = (await apiRes.json()) as VaultExportPayload & { mode?: string };
        if (Array.isArray(payload.runs) && payload.runs.length > 0) {
          setRuns(payload.runs);
          if (!preserveSelection) {
            applyInitialSelection(payload.runs);
          } else {
            const validIds = new Set(payload.runs.map((r) => r.id));
            setSelectedRunId((cur) => (validIds.has(cur) ? cur : payload.runs[0].id));
            setBaselineRunIds((cur) => cur.filter((id) => validIds.has(id)));
          }
          setApiMode(
            payload.mode === 'live-duckdb-agg'
              ? 'live-duckdb-agg'
              : payload.mode === 'live-duckdb'
              ? 'live-duckdb'
              : 'cached-json'
          );
          return;
        }
        // Vault is empty — fall back to built-in sample runs
        setRuns(MOCK_TEST_RUNS);
        setSelectedRunId(MOCK_TEST_RUNS[0].id);
        setBaselineRunIds([]);
        setApiMode('mock-only');
        runsLoadedRef.current = true;
        return;
      }
    } catch {
      // API not running — fall back to static vault-runs.json
    }

    try {
      const res = await fetch('/vault-runs.json');
      if (res.ok) {
        const payload = (await res.json()) as VaultExportPayload;
        if (Array.isArray(payload.runs) && payload.runs.length > 0) {
          setRuns(payload.runs);
          if (!preserveSelection) {
            applyInitialSelection(payload.runs);
          } else {
            const validIds = new Set(payload.runs.map((r) => r.id));
            setSelectedRunId((cur) => (validIds.has(cur) ? cur : payload.runs[0].id));
            setBaselineRunIds((cur) => cur.filter((id) => validIds.has(id)));
          }
          setApiMode('cached-json');
          return;
        }
      }
    } catch {
      // Silently fall back to built-in sample data
    }
    runsLoadedRef.current = true;
  }, [applyInitialSelection]);

  useEffect(() => {
    if (isOffline) return;
    loadVaultRuns(false);
  }, [loadVaultRuns, isOffline]);

  useEffect(() => {
    if (isOffline) return;
    let cancelled = false;
    async function checkAuth() {
      try {
        const res = await fetch('/api/auth/status');
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (!cancelled && data.ok) {
          setIsAdmin(Boolean(data.authenticated));
          setAdminUsername(data.username || null);
          setSetupRequired(Boolean(data.setupRequired));
          if (data.aiChatbot) {
            setAiChatbotEnabled(Boolean(data.aiChatbot.enabled));
            setAiChatbotAllowViewers(Boolean(data.aiChatbot.allowViewers));
          }
          if (data.themes) {
            if (data.themes.darkTheme) {
              setDarkThemePreset(normalizeDarkThemePreset(data.themes.darkTheme));
            }
            if (data.themes.lightTheme) {
              setLightThemePreset(normalizeLightThemePreset(data.themes.lightTheme));
            }
          }
        }
      } catch {
        // Default to Read-Only Viewer if API is unavailable
      }
    }
    checkAuth();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore network error
    }
    setIsAdmin(false);
    setAdminUsername(null);
    if (
      activeTab === 'settings' ||
      activeTab === 'database' ||
      activeTab === 'register' ||
      activeTab === 'diagnostics' ||
      activeTab === 'chart-studio' ||
      (activeTab === 'custom-charts' && !showCustomChartsInReport)
    ) {
      setActiveTab('overview');
    }
  };

  const rawSelectedRun = useMemo(
    () => runs.find((r) => r.id === selectedRunId) ?? runs[0],
    [runs, selectedRunId]
  );

  const rawBaselineRuns = useMemo(
    () =>
      baselineRunIds
        .filter((id) => id && id !== rawSelectedRun.id)
        .slice(0, MAX_BASELINES)
        .map((id) => runs.find((r) => r.id === id))
        .filter((r): r is PerformanceTestRun => Boolean(r)),
    [runs, baselineRunIds, rawSelectedRun.id]
  );

  useEffect(() => {
    setBaselineRunIds((prev) => prev.filter((id) => id !== selectedRunId));
    if (skipNextRunResetRef.current) {
      skipNextRunResetRef.current = false;
      return;
    }
    setAppFilter(EMPTY_MULTI_FILTER);
    setScenarioFilter(EMPTY_MULTI_FILTER);
    setEndpointFilter(EMPTY_MULTI_FILTER);
    setScopedTimeSeries(null);
    setScopedBaseTimeSeriesMap({});
  }, [selectedRunId]);

  const buildShareUrl = useCallback(() => {
    const params = new URLSearchParams();
    if (selectedRunId) params.set('run', selectedRunId);
    const activeBaseIds = baselineRunIds.filter((id) => id && id !== selectedRunId).slice(0, MAX_BASELINES);
    params.set('base', activeBaseIds.length > 0 ? activeBaseIds.join(',') : 'none');
    const safeTab = SHAREABLE_TABS.includes(activeTab) ? activeTab : 'overview';
    if (safeTab !== 'overview') params.set('tab', safeTab);
    if (appFilter.values.length > 0) {
      params.set('appMode', appFilter.mode);
      params.set('apps', JSON.stringify(appFilter.values));
    }
    if (scenarioFilter.values.length > 0) {
      params.set('scenMode', scenarioFilter.mode);
      params.set('scenarios', JSON.stringify(scenarioFilter.values));
    }
    if (endpointFilter.values.length > 0) {
      params.set('epMode', endpointFilter.mode);
      params.set('endpoints', JSON.stringify(endpointFilter.values));
    }
    const qs = params.toString();
    return `${window.location.origin}${window.location.pathname}${qs ? `?${qs}` : ''}`;
  }, [selectedRunId, baselineRunIds, activeTab, appFilter, scenarioFilter, endpointFilter]);

  useEffect(() => {
    if (isOffline || !runsLoadedRef.current) return;
    try {
      const nextUrl = buildShareUrl();
      window.history.replaceState(null, '', nextUrl);
    } catch {
      // ignore history errors
    }
  }, [buildShareUrl, isOffline]);

  const handleShareLink = useCallback(async () => {
    const shareUrl = buildShareUrl();
    try {
      await navigator.clipboard.writeText(shareUrl);
      return true;
    } catch {
      window.prompt('Copy shareable read-only link:', shareUrl);
      return true;
    }
  }, [buildShareUrl]);

  const hasGlobalFilter =
    appFilter.values.length > 0 ||
    scenarioFilter.values.length > 0 ||
    endpointFilter.values.length > 0;

  useEffect(() => {
    if (isOffline) return;
    if (!hasGlobalFilter || rawSelectedRun.source !== 'duckdb-vault') {
      setScopedTimeSeries(null);
      setScopedBaseTimeSeriesMap({});
      return;
    }
    let cancelled = false;
    const params = new URLSearchParams();
    if (appFilter.values.length > 0) {
      params.set('appMode', appFilter.mode);
      params.set('apps', JSON.stringify(appFilter.values));
    }
    if (scenarioFilter.values.length > 0) {
      params.set('scenarioMode', scenarioFilter.mode);
      params.set('scenarios', JSON.stringify(scenarioFilter.values));
    }
    if (endpointFilter.values.length > 0) {
      params.set('endpointMode', endpointFilter.mode);
      params.set('endpoints', JSON.stringify(endpointFilter.values));
    }

    async function fetchScoped() {
      try {
        const res = await fetch(
          `/api/runs/${encodeURIComponent(rawSelectedRun.id)}/timeseries?${params.toString()}`
        );
        if (res.ok && !cancelled) {
          const data = (await res.json()) as { timeSeries?: TelemetryPoint[] };
          setScopedTimeSeries(data.timeSeries && data.timeSeries.length > 0 ? data.timeSeries : null);
        }
      } catch {
        if (!cancelled) setScopedTimeSeries(null);
      }

      const vaultBases = rawBaselineRuns.filter((b) => b.source === 'duckdb-vault');
      if (vaultBases.length > 0) {
        const entries = await Promise.all(
          vaultBases.map(async (b) => {
            try {
              const bRes = await fetch(
                `/api/runs/${encodeURIComponent(b.id)}/timeseries?${params.toString()}`
              );
              if (bRes.ok) {
                const bData = (await bRes.json()) as { timeSeries?: TelemetryPoint[] };
                if (bData.timeSeries && bData.timeSeries.length > 0) {
                  return [b.id, bData.timeSeries] as const;
                }
              }
            } catch {
              // ignore individual baseline fetch error
            }
            return null;
          })
        );
        if (!cancelled) {
          const nextMap: Record<string, TelemetryPoint[]> = {};
          for (const e of entries) {
            if (e) nextMap[e[0]] = e[1];
          }
          setScopedBaseTimeSeriesMap(nextMap);
        }
      } else if (!cancelled) {
        setScopedBaseTimeSeriesMap({});
      }
    }
    fetchScoped();
    return () => {
      cancelled = true;
    };
  }, [hasGlobalFilter, rawSelectedRun.id, rawSelectedRun.source, rawBaselineRuns, appFilter, scenarioFilter, endpointFilter]);

  const availableApps = useMemo(
    () => (rawSelectedRun.apps || []).map((a) => a.appName),
    [rawSelectedRun.apps]
  );
  const availableScenarios = useMemo(() => {
    const scs = (rawSelectedRun.scenarios || []).filter((s) =>
      matchesMultiFilter(s.appName, appFilter)
    );
    return [...new Set(scs.map((s) => s.scenario))];
  }, [rawSelectedRun.scenarios, appFilter]);
  const availableEndpoints = useMemo(() => {
    const eps = rawSelectedRun.endpoints.filter(
      (e) =>
        matchesMultiFilter(e.appName, appFilter) &&
        matchesMultiFilter(e.scenario, scenarioFilter)
    );
    return [...new Set(eps.map((e) => e.endpoint))];
  }, [rawSelectedRun.endpoints, appFilter, scenarioFilter]);

  const selectedRun = useMemo(
    () =>
      applyGlobalScope(
        rawSelectedRun,
        appFilter,
        scenarioFilter,
        endpointFilter,
        scopedTimeSeries
      ),
    [rawSelectedRun, appFilter, scenarioFilter, endpointFilter, scopedTimeSeries]
  );

  const baselineRuns = useMemo(
    () =>
      rawBaselineRuns.map((b) =>
        applyGlobalScope(
          b,
          appFilter,
          scenarioFilter,
          endpointFilter,
          scopedBaseTimeSeriesMap[b.id] ?? null
        )
      ),
    [rawBaselineRuns, appFilter, scenarioFilter, endpointFilter, scopedBaseTimeSeriesMap]
  );

  const baselineRun = baselineRuns[0] ?? null;

  const baselineSeriesOverlays = useMemo(
    () =>
      baselineRuns.map((b) => {
        const m = b.name.match(/#([^\s]+)$/);
        const label = m ? `#${m[1]}` : `#${b.id.replace(/^vault-[a-z0-9_]+-/i, '')}`;
        return { id: b.id, label, data: b.timeSeries };
      }),
    [baselineRuns]
  );

  const scopedVaultRuns = useMemo(
    () =>
      runs
        .filter((r) => r.source === 'duckdb-vault')
        .map((r) => applyGlobalScope(r, appFilter, scenarioFilter, endpointFilter, null)),
    [runs, appFilter, scenarioFilter, endpointFilter]
  );

  const visibleSeries = selectedRun.timeSeries;

  const handleExportReport = () => {
    const reportBlob = new Blob(
      [
        JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            scope: { appFilter, scenarioFilter, endpointFilter },
            run: {
              ...selectedRun,
              timeSeries: visibleSeries,
            },
            baselineRun: baselineRun
              ? { id: baselineRun.id, name: baselineRun.name, summary: baselineRun.summary }
              : null,
          },
          null,
          2
        ),
      ],
      { type: 'application/json' }
    );
    const url = URL.createObjectURL(reportBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${selectedRun.id}-report.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const vaultCount = runs.filter((r) => r.source === 'duckdb-vault').length;
  const rtEnabled = selectedRun.sla.rtEnabled !== false;
  const errEnabled = selectedRun.sla.errorEnabled !== false;

  const breachCount = useMemo(
    () =>
      selectedRun.endpoints.filter((ep) => {
        const p95B = ep.rtBreached !== undefined ? ep.rtBreached : rtEnabled && ep.p95 > ep.slaP95Ms;
        const errB =
          ep.errorBreached !== undefined
            ? ep.errorBreached
            : errEnabled && ep.errorPct > selectedRun.sla.errorRatePct;
        return p95B || errB;
      }).length,
    [selectedRun, rtEnabled, errEnabled]
  );

  const totalErrorCount = useMemo(
    () => selectedRun.httpErrors.reduce((acc, g) => acc + g.count, 0),
    [selectedRun.httpErrors]
  );

  const topSlowest5 = useMemo(
    () => [...selectedRun.endpoints].sort((a, b) => b.p95 - a.p95).slice(0, 5),
    [selectedRun.endpoints]
  );

  const scopeLabel = describeScope(appFilter, scenarioFilter, endpointFilter);
  const scopeKey = `${selectedRun.id}|${baselineRuns.map((b) => b.id).join(',')}|${JSON.stringify({
    appFilter,
    scenarioFilter,
    endpointFilter,
  })}`;

  const showCustomCharts = isOffline
    ? Boolean(offlineData?.diagnostics?.enabled && customCharts.length > 0)
    : isAdmin || (showCustomChartsInReport && customCharts.length > 0);

  useEffect(() => {
    if (isOffline || !rawSelectedRun?.id) return;
    let cancelled = false;
    async function loadCustomCharts() {
      try {
        const res = await fetch(
          `/api/diagnostic-charts?runId=${encodeURIComponent(rawSelectedRun.id)}`
        );
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (!cancelled && data.ok) {
          setCustomCharts(Array.isArray(data.charts) ? data.charts : []);
          setShowCustomChartsInReport(Boolean(data.showInReport));
        }
      } catch {
        // ignore if API unavailable
      }
    }
    loadCustomCharts();
    return () => {
      cancelled = true;
    };
  }, [rawSelectedRun?.id, isAdmin, isOffline]);

  const handleToggleCustomChartsVisibility = async (next: boolean) => {
    setShowCustomChartsInReport(next);
    try {
      await fetch('/api/diagnostic-charts/visibility', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: rawSelectedRun.id, showInReport: next }),
      });
    } catch {
      // ignore network error
    }
  };

  const handleDeleteCustomChart = async (chartId: string) => {
    try {
      const res = await fetch(`/api/diagnostic-charts/${encodeURIComponent(chartId)}`, {
        method: 'DELETE',
      });
      if (res.ok) {
        setCustomCharts((prev) => prev.filter((c) => c.chartId !== chartId));
        setEditingStudioChart((cur) => (cur?.chartId === chartId ? null : cur));
      }
    } catch {
      // ignore network error; chart remains in list
    }
  };

  const handleRenameCustomChart = async (chartId: string, nextTitle: string) => {
    try {
      const res = await fetch(`/api/diagnostic-charts/${encodeURIComponent(chartId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: nextTitle }),
      });
      if (res.ok) {
        setCustomCharts((prev) =>
          prev.map((c) => (c.chartId === chartId ? { ...c, title: nextTitle } : c))
        );
      }
    } catch {
      // ignore network error
    }
  };

  const handleReorderCustomCharts = async (chartIds: string[]) => {
    const previous = customCharts;
    setCustomCharts((prev) => {
      const byId = new Map(prev.map((c) => [c.chartId, c]));
      return chartIds.map((id) => byId.get(id)).filter((c): c is SavedDiagnosticChart => Boolean(c));
    });
    try {
      const res = await fetch('/api/diagnostic-charts/reorder', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: rawSelectedRun.id, chartIds }),
      });
      if (!res.ok) setCustomCharts(previous);
    } catch {
      setCustomCharts(previous);
    }
  };

  const handleUpdateChartObservation = (
    chartId: string,
    obs: ChartObservationPayload | null
  ) => {
    setCustomCharts((prev) =>
      prev.map((c) => (c.chartId === chartId ? { ...c, observation: obs } : c))
    );
  };

  const handleExportStaticHtml = async () => {
    const diagnosticsForExport =
      showCustomChartsInReport && customCharts.length > 0
        ? { enabled: true, charts: customCharts }
        : null;

    const { exportStaticHtmlReport } = await import('./utils/staticHtmlExport');
    await exportStaticHtmlReport({
      run: selectedRun,
      baselineRun,
      baselineRuns,
      vaultRuns: scopedVaultRuns,
      allRuns: runs,
      selectedRunId: rawSelectedRun.id,
      baselineRunIds,
      scopedTimeSeries,
      scopedBaseTimeSeriesMap,
      scope: { appFilter, scenarioFilter, endpointFilter },
      scopeKey,
      visibleSeries,
      scopeLabel,
      theme,
      themePreset: activeThemePreset,
      darkThemePreset,
      lightThemePreset,
      aiSummary: activeAiSummary,
      rawErrorDetails: rawSelectedRun.errorDetails,
      diagnostics: diagnosticsForExport,
    });
  };

  return (
    <div className="min-h-screen bg-[#0B0F19] text-[#F9FAFB]">
      <TopNavBar
        runs={runs}
        selectedRun={rawSelectedRun}
        onSelectRun={setSelectedRunId}
        baselineRunIds={baselineRunIds}
        onChangeBaselineRunIds={(ids) => setBaselineRunIds(ids.slice(0, MAX_BASELINES))}
        onShareLink={handleShareLink}
        onExportHtml={handleExportStaticHtml}
        onOpenConfluence={() => setConfluenceModalOpen(true)}
        onOpenEmail={() => setEmailModalOpen(true)}
        onExportReport={handleExportReport}
        vaultCount={vaultCount}
        theme={theme}
        darkThemePreset={darkThemePreset}
        lightThemePreset={lightThemePreset}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        isAdmin={isAdmin}
        adminUsername={adminUsername}
        onOpenLogin={() => setLoginModalOpen(true)}
        onLogout={handleLogout}
        onGoHome={() => {
          setActiveTab('overview');
          setDrilldownStack([]);
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }}
        offlineMode={isOffline}
      />

      <div className="flex flex-col md:flex-row">
        <SideNav
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          collapsed={sidebarCollapsed}
          onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
          appCount={selectedRun.apps?.length ?? 0}
          endpointCount={selectedRun.endpoints.length}
          scenarioCount={selectedRun.scenarios?.length ?? 0}
          vaultCount={vaultCount}
          errorCount={totalErrorCount}
          breachCount={breachCount}
          hasBaseline={baselineRuns.length > 0}
          isAdmin={isAdmin}
          showCustomCharts={showCustomCharts}
          customChartCount={customCharts.length}
        />

        <main className="min-w-0 flex-1 space-y-3 px-4 py-3.5 lg:px-6">
          {/* Run Meta Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#1F2937] bg-[#111827]/70 px-3.5 py-2 text-[11px] text-[#9CA3AF]">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span>
                Run:{' '}
                <strong className="font-medium text-[#F9FAFB]">{selectedRun.name}</strong>
              </span>
              {baselineRuns.length > 0 && (
                <span>
                  {baselineRuns.length === 1 ? 'Baseline:' : `Baselines (${baselineRuns.length}):`}{' '}
                  <strong className="font-medium text-[#A5B4FC]">
                    {baselineRuns.map((b) => b.name).join(' · ')}
                  </strong>
                </span>
              )}
              <span>
                Window:{' '}
                <span className="metric-num text-[#F9FAFB]">
                  {selectedRun.startedAt.replace('T', ' ').replace('Z', ' UTC')}
                </span>
              </span>
              <span>
                Duration:{' '}
                <span className="metric-num text-[#F9FAFB]">
                  {selectedRun.durationMinutes} min
                </span>
              </span>
            </div>
            <div className="flex items-center gap-3">
              <span>
                Source:{' '}
                <span className="metric-num text-[#06B6D4]">
                  {isOffline
                    ? `Offline Snapshot (${offlineData?.exportedAt?.replace('T', ' ').slice(0, 16) || 'static'} UTC)`
                    : selectedRun.source === 'duckdb-vault'
                    ? apiMode === 'live-duckdb-agg'
                      ? 'DuckDB Vault (Pre-Aggregated)'
                      : apiMode === 'live-duckdb'
                      ? 'DuckDB Vault (Performance_Vault.db)'
                      : 'DuckDB Vault Snapshot (JSON)'
                    : 'Built-in Sample Data'}
                </span>
              </span>
            </div>
          </div>

          {/* Global Multi-Select Include / Exclude Filter Bar */}
          {activeTab !== 'glossary' &&
            activeTab !== 'settings' &&
            activeTab !== 'database' &&
            activeTab !== 'register' &&
            activeTab !== 'diagnostics' &&
            activeTab !== 'chart-studio' &&
            activeTab !== 'custom-charts' && (
            <GlobalFilterBar
              apps={availableApps}
              scenarios={availableScenarios}
              endpoints={availableEndpoints}
              appFilter={appFilter}
              scenarioFilter={scenarioFilter}
              endpointFilter={endpointFilter}
              onChangeAppFilter={(next) => {
                setAppFilter(next);
              }}
              onChangeScenarioFilter={(next) => {
                setScenarioFilter(next);
              }}
              onChangeEndpointFilter={setEndpointFilter}
              onReset={() => {
                setAppFilter(EMPTY_MULTI_FILTER);
                setScenarioFilter(EMPTY_MULTI_FILTER);
                setEndpointFilter(EMPTY_MULTI_FILTER);
              }}
            />
          )}

          {/* TAB 1: OVERVIEW */}
          <ErrorBoundary resetKey={`${activeTab}|${selectedRunId}`}>
          {activeTab === 'overview' && (
            <>
              <ExecutiveSummaryBanner
                run={selectedRun}
                baselineRun={baselineRun}
                baselineRuns={baselineRuns}
                selectedApp={scopeLabel}
                scopeKey={scopeKey}
                isAdmin={isAdmin}
                onActiveAiChange={setActiveAiSummary}
                offlineMode={isOffline}
                initialAiSummary={offlineData?.aiSummary}
              />

              <KpiSummaryRow
                run={selectedRun}
                baselineRun={baselineRun}
                baselineRuns={baselineRuns}
                visibleSeries={hasGlobalFilter && !scopedTimeSeries ? [] : visibleSeries}
              />

              <TelemetryChartsRow
                data={visibleSeries}
                baselineSeries={baselineSeriesOverlays}
                slaP95Ms={selectedRun.sla.p95Ms}
                theme={theme}
              />

              <section className="grid grid-cols-1 gap-3 lg:grid-cols-12">
                <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden lg:col-span-7">
                  <div className="flex items-center justify-between border-b border-[#1F2937] px-3.5 py-2">
                    <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                      <Flame className="h-3.5 w-3.5 text-[#F59E0B]" />
                      Top 5 Slowest Transactions (P95)
                    </h3>
                    <button
                      type="button"
                      onClick={() => setActiveTab('transactions')}
                      className="no-print inline-flex items-center gap-1 text-[11px] font-medium text-[#22D3EE] hover:underline"
                    >
                      View all {selectedRun.endpoints.length}
                      <ArrowRight className="h-3 w-3" />
                    </button>
                  </div>
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#1F2937] bg-[#0B0F19]/60 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                        <th className="px-3 py-1.5">Transaction</th>
                        <th className="px-3 py-1.5 text-right">Samples</th>
                        <th className="px-3 py-1.5 text-right">P95 (ms)</th>
                        <th className="px-3 py-1.5 text-right">Error %</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1F2937]/70">
                      {topSlowest5.map((ep) => (
                        <tr
                          key={`${ep.appName || ''}-${ep.scenario || ''}-${ep.endpoint}`}
                          className="hover:bg-[#1F2937]/40 cursor-pointer"
                          onClick={() => openDrilldown({ kind: 'endpoint', endpoint: ep })}
                          title="Click to inspect transaction timeline and errors"
                        >
                          <td className="metric-num max-w-[280px] truncate px-3 py-1.5 font-medium text-[#F9FAFB]">
                            {ep.endpoint}
                          </td>
                          <td className="metric-num px-3 py-1.5 text-right text-[#9CA3AF]">
                            {ep.samples.toLocaleString()}
                          </td>
                          <td className="metric-num px-3 py-1.5 text-right font-semibold text-[#F59E0B]">
                            {ep.p95.toLocaleString()}
                          </td>
                          <td
                            className={`metric-num px-3 py-1.5 text-right font-semibold ${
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

                <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden lg:col-span-5">
                  <div className="flex items-center justify-between border-b border-[#1F2937] px-3.5 py-2">
                    <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                      <AlertOctagon className="h-3.5 w-3.5 text-[#EF4444]" />
                      Error Snapshot
                    </h3>
                    <button
                      type="button"
                      onClick={() => setActiveTab('errors')}
                      className="no-print inline-flex items-center gap-1 text-[11px] font-medium text-[#22D3EE] hover:underline"
                    >
                      Open Diagnostics
                      <ArrowRight className="h-3 w-3" />
                    </button>
                  </div>
                  <div className="p-3.5">
                    {selectedRun.httpErrors.length === 0 ? (
                      <div className="rounded border border-[#10B981]/30 bg-[#10B981]/10 px-3 py-4 text-center text-xs text-[#10B981]">
                        Zero HTTP errors recorded in this scope.
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {selectedRun.httpErrors.slice(0, 4).map((err) => (
                          <div key={`${err.code}-${err.label}`} className="space-y-1">
                            <div className="flex items-center justify-between text-xs">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="metric-num rounded bg-[#EF4444]/15 border border-[#EF4444]/30 px-1.5 py-0.5 text-[10px] font-semibold text-[#EF4444]">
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
                </div>
              </section>
            </>
          )}

          {/* TAB 2: APPLICATIONS */}
          {activeTab === 'applications' && (
            <EndpointAndErrorsSection
              run={selectedRun}
              baselineRun={baselineRun}
              baselineRuns={baselineRuns}
              selectedApp="ALL"
              onSelectApp={(a) =>
                setAppFilter(a === 'ALL' ? EMPTY_MULTI_FILTER : { mode: 'include', values: [a] })
              }
              endpoints={selectedRun.endpoints}
              apps={selectedRun.apps}
              scenarios={selectedRun.scenarios}
              httpErrors={selectedRun.httpErrors}
              assertionFailures={selectedRun.assertionFailures}
              errorRateSlaPct={selectedRun.sla.errorRatePct}
              forcedView="applications"
              theme={theme}
              onSelectAppDrilldown={(app) => openDrilldown({ kind: 'app', app })}
              onSelectScenario={(scenario) => openDrilldown({ kind: 'scenario', scenario })}
              onSelectTransaction={(endpoint) => openDrilldown({ kind: 'endpoint', endpoint })}
            />
          )}

          {/* TAB 3: TRANSACTIONS */}
          {activeTab === 'transactions' && (
            <EndpointAndErrorsSection
              run={selectedRun}
              baselineRun={baselineRun}
              baselineRuns={baselineRuns}
              selectedApp="ALL"
              onSelectApp={(a) =>
                setAppFilter(a === 'ALL' ? EMPTY_MULTI_FILTER : { mode: 'include', values: [a] })
              }
              endpoints={selectedRun.endpoints}
              apps={selectedRun.apps}
              scenarios={selectedRun.scenarios}
              httpErrors={selectedRun.httpErrors}
              assertionFailures={selectedRun.assertionFailures}
              errorRateSlaPct={selectedRun.sla.errorRatePct}
              forcedView="endpoints"
              theme={theme}
              onSelectTransaction={(endpoint) => openDrilldown({ kind: 'endpoint', endpoint })}
            />
          )}

          {/* TAB 3: SCENARIOS */}
          {activeTab === 'scenarios' && (
            <EndpointAndErrorsSection
              run={selectedRun}
              baselineRun={baselineRun}
              baselineRuns={baselineRuns}
              selectedApp="ALL"
              onSelectApp={(a) =>
                setAppFilter(a === 'ALL' ? EMPTY_MULTI_FILTER : { mode: 'include', values: [a] })
              }
              endpoints={selectedRun.endpoints}
              apps={selectedRun.apps}
              scenarios={selectedRun.scenarios}
              httpErrors={selectedRun.httpErrors}
              assertionFailures={selectedRun.assertionFailures}
              errorRateSlaPct={selectedRun.sla.errorRatePct}
              forcedView="scenarios"
              theme={theme}
              onSelectScenario={(scenario) => openDrilldown({ kind: 'scenario', scenario })}
            />
          )}

          {/* TAB 4: COMPARE VS BASE & APP HEALTH */}
          {activeTab === 'compare' && (
            <EndpointAndErrorsSection
              run={selectedRun}
              baselineRun={baselineRun}
              baselineRuns={baselineRuns}
              selectedApp="ALL"
              onSelectApp={(a) =>
                setAppFilter(a === 'ALL' ? EMPTY_MULTI_FILTER : { mode: 'include', values: [a] })
              }
              endpoints={selectedRun.endpoints}
              apps={selectedRun.apps}
              scenarios={selectedRun.scenarios}
              httpErrors={selectedRun.httpErrors}
              assertionFailures={selectedRun.assertionFailures}
              errorRateSlaPct={selectedRun.sla.errorRatePct}
              forcedView="compare"
              theme={theme}
              onSelectTransaction={(endpoint) => openDrilldown({ kind: 'endpoint', endpoint })}
              onSelectScenario={(scenario) => openDrilldown({ kind: 'scenario', scenario })}
              onSelectAppDrilldown={(app) => openDrilldown({ kind: 'app', app })}
            />
          )}

          {/* LAZY SECONDARY & ADMIN TABS */}
          <Suspense
            fallback={
              <div className="flex items-center justify-center gap-2 rounded-lg border border-[#1F2937] bg-[#111827] py-16 text-xs text-[#9CA3AF]">
                <Loader2 className="h-4 w-4 animate-spin text-[#06B6D4]" />
                Loading view...
              </div>
            }
          >
            {/* TAB 5: HISTORICAL TRENDS */}
            {activeTab === 'trends' && (
              <TrendsView
                vaultRuns={scopedVaultRuns}
                activeRunId={rawSelectedRun.id}
                theme={theme}
              />
            )}

            {/* TAB 6: ERRORS & DIAGNOSTICS */}
            {activeTab === 'errors' && (
              <ErrorsDiagnosticsView
                timeSeries={visibleSeries}
                httpErrors={selectedRun.httpErrors}
                assertionFailures={selectedRun.assertionFailures}
                errorDetails={rawSelectedRun.errorDetails}
                theme={theme}
              />
            )}

            {/* TAB 6b: CUSTOM CHARTS (Curated report charts & observations) */}
            {activeTab === 'custom-charts' && showCustomCharts && (
              <CustomChartsView
                run={rawSelectedRun}
                charts={customCharts}
                showInReport={showCustomChartsInReport}
                isAdmin={isAdmin}
                offlineMode={isOffline}
                theme={theme}
                onToggleShowInReport={handleToggleCustomChartsVisibility}
                onDeleteChart={handleDeleteCustomChart}
                onUpdateObservation={handleUpdateChartObservation}
                onRenameChart={handleRenameCustomChart}
                onReorderCharts={handleReorderCustomCharts}
                onEditInStudio={(chart) => {
                  setEditingStudioChart(chart);
                  setActiveTab('chart-studio');
                }}
                onOpenBuilder={() => setActiveTab('chart-studio')}
              />
            )}

            {/* TAB 6c: DIAGNOSTIC CHARTS (Admin-only Chart Builder workbench — stays mounted once visited) */}
            {(visitedDiagnostics || activeTab === 'diagnostics') && isAdmin && !isOffline && (
              <div className={activeTab === 'diagnostics' ? '' : 'hidden'}>
                <DiagnosticChartsView
                  run={rawSelectedRun}
                  baselineRuns={rawBaselineRuns}
                  theme={theme}
                  savedChartCount={customCharts.length}
                  onChartSaved={(chart, nextShow) => {
                    setCustomCharts((prev) => [...prev, chart]);
                    setShowCustomChartsInReport(nextShow);
                  }}
                  onOpenCustomCharts={() => setActiveTab('custom-charts')}
                />
              </div>
            )}

            {/* TAB 6d: CHART STUDIO (Admin Tableau-style Chart Workbench — stays mounted once visited) */}
            {(visitedChartStudio || activeTab === 'chart-studio') && isAdmin && !isOffline && (
              <div className={activeTab === 'chart-studio' ? '' : 'hidden'}>
                <ChartStudioView
                  vaultRuns={runs.filter((r) => r.source === 'duckdb-vault')}
                  currentRun={rawSelectedRun}
                  baselineRuns={rawBaselineRuns}
                  theme={theme}
                  editingChart={editingStudioChart}
                  onChartSaved={(chart, nextShow) => {
                    setCustomCharts((prev) => [...prev, chart]);
                    setShowCustomChartsInReport(nextShow);
                  }}
                  onChartUpdated={(updated) => {
                    setCustomCharts((prev) =>
                      prev.map((c) => (c.chartId === updated.chartId ? updated : c))
                    );
                  }}
                  onCancelEdit={() => setEditingStudioChart(null)}
                  onOpenCustomCharts={() => setActiveTab('custom-charts')}
                />
              </div>
            )}

            {/* TAB 6: HELP & GLOSSARY */}
            {activeTab === 'glossary' && (
              <GlossaryView isAdmin={isAdmin} offlineMode={isOffline} />
            )}

            {/* TAB 7: REGISTER RUN (Admin only) */}
            {activeTab === 'register' && isAdmin && (
              <RegisterRunView
                vaultRuns={runs.filter((r) => r.source === 'duckdb-vault')}
                onRunRegistered={async () => {
                  await loadVaultRuns(true);
                }}
                onOpenRun={(runId) => {
                  const matched = matchRunByParam(runs, runId);
                  setSelectedRunId(matched || runId);
                  setActiveTab('overview');
                }}
              />
            )}

            {/* TAB 8: DB EXPLORER (Admin only) */}
            {activeTab === 'database' && isAdmin && (
              <DatabaseExplorerView
                currentRunId={rawSelectedRun.id}
                baselineRunId={baselineRunIds[0] || ''}
              />
            )}

            {/* TAB 9: SETTINGS (Admin only) */}
            {activeTab === 'settings' && isAdmin && (
              <SettingsView
                vaultRuns={runs.filter((r) => r.source === 'duckdb-vault')}
                onSettingsSaved={async (updated) => {
                  if (updated?.darkTheme) {
                    setDarkThemePreset(normalizeDarkThemePreset(updated.darkTheme));
                  }
                  if (updated?.lightTheme) {
                    setLightThemePreset(normalizeLightThemePreset(updated.lightTheme));
                  }
                  if (typeof updated?.aiChatbotEnabled === 'boolean') {
                    setAiChatbotEnabled(updated.aiChatbotEnabled);
                  }
                  if (typeof updated?.aiChatbotAllowViewers === 'boolean') {
                    setAiChatbotAllowViewers(updated.aiChatbotAllowViewers);
                  }
                  await loadVaultRuns(true);
                }}
                onOpenRegisterView={() => setActiveTab('register')}
              />
            )}
          </Suspense>
          </ErrorBoundary>
        </main>
      </div>

      <ErrorBoundary
        resetKey={
          activeDrilldown
            ? activeDrilldown.kind === 'endpoint'
              ? `ep:${activeDrilldown.endpoint.endpoint}`
              : activeDrilldown.kind === 'scenario'
              ? `sc:${activeDrilldown.scenario.scenario}`
              : `app:${activeDrilldown.app.appName}`
            : 'drawer'
        }
      >
        <Suspense fallback={null}>
          {activeDrilldown && (
            <TransactionDrilldownDrawer
              target={activeDrilldown}
              run={selectedRun}
              baselineRuns={baselineRuns}
              rawErrorDetails={rawSelectedRun.errorDetails}
              theme={theme}
              onClose={closeDrilldown}
              onNavigateTarget={pushDrilldown}
              onBack={popDrilldown}
              canGoBack={drilldownStack.length > 1}
              onScopeApp={(a) =>
                setAppFilter(a === 'ALL' ? EMPTY_MULTI_FILTER : { mode: 'include', values: [a] })
              }
              offlineMode={isOffline}
            />
          )}
        </Suspense>
      </ErrorBoundary>

      <LoginModal
        open={loginModalOpen}
        setupRequired={setupRequired}
        onClose={() => setLoginModalOpen(false)}
        onSuccess={(username) => {
          setIsAdmin(true);
          setAdminUsername(username);
          setSetupRequired(false);
          setLoginModalOpen(false);
        }}
      />
      <Suspense fallback={null}>
        {confluenceModalOpen && (
          <ConfluencePublishModal
            isOpen={confluenceModalOpen}
            onClose={() => setConfluenceModalOpen(false)}
            run={selectedRun}
            baselineRuns={baselineRuns}
            selectedApp={scopeLabel}
            isAdmin={isAdmin}
            offlineMode={isOffline}
            theme={theme}
            savedAiSummary={
              activeAiSummary
                ? {
                    paragraphs: activeAiSummary.paragraphs,
                    nextSteps: activeAiSummary.nextSteps,
                    provider: activeAiSummary.provider,
                    model: activeAiSummary.model || '',
                    updatedAt: activeAiSummary.updatedAt,
                  }
                : null
            }
            buildShareUrl={buildShareUrl}
            onOpenSettings={() => setActiveTab('settings')}
          />
        )}
        {emailModalOpen && (
          <EmailReportModal
            isOpen={emailModalOpen}
            onClose={() => setEmailModalOpen(false)}
            run={selectedRun}
            baselineRuns={baselineRuns}
            selectedApp={scopeLabel}
            isAdmin={isAdmin}
            offlineMode={isOffline}
            theme={theme}
            savedAiSummary={
              activeAiSummary
                ? {
                    paragraphs: activeAiSummary.paragraphs,
                    nextSteps: activeAiSummary.nextSteps,
                    provider: activeAiSummary.provider,
                    model: activeAiSummary.model || '',
                    updatedAt: activeAiSummary.updatedAt,
                  }
                : null
            }
            buildShareUrl={buildShareUrl}
            onOpenSettings={() => setActiveTab('settings')}
          />
        )}
        {!isOffline && aiChatbotEnabled && (isAdmin || aiChatbotAllowViewers) && aiChatOpen && (
          <AiChatDrawer
            isOpen={aiChatOpen}
            onClose={() => setAiChatOpen(false)}
            run={selectedRun}
            baselineRuns={baselineRuns}
            selectedApp={scopeLabel}
            isAdmin={isAdmin}
          />
        )}
      </Suspense>
      {!isOffline && aiChatbotEnabled && (isAdmin || aiChatbotAllowViewers) && !aiChatOpen && (
        <button
          type="button"
          onClick={() => setAiChatOpen(true)}
          className="no-print fixed bottom-5 right-5 z-40 inline-flex items-center gap-2 rounded-full border border-[#06B6D4]/60 bg-[#111827] px-4 py-2 text-xs font-semibold text-[#22D3EE] shadow-xl hover:bg-[#06B6D4]/15 transition-all"
          title="Ask Perf-Delta AI about this run or query DuckDB"
        >
          <Sparkles className="h-3.5 w-3.5" />
          Ask AI
        </button>
      )}
      <GlobalTooltipLayer />
    </div>
  );
};

export default App;
