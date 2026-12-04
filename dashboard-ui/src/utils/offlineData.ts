import { MultiFilterState } from '../components/MultiSelectFilter';
import { PerformanceTestRun, TelemetryPoint } from '../types/performance';

export interface OfflineAiSummaryPayload {
  provider: string;
  model: string;
  paragraphs: string[];
  nextSteps: string[];
  updatedBy?: string;
  updatedAt?: string;
}

export type LegendByMode = 'testId' | 'app' | 'scenario' | 'transaction';

export interface LegendSeriesItem {
  key: string;
  label: string;
  color: string;
}

export interface HistogramBin {
  binStart: number;
  binEnd: number | null;
  label: string;
  count: number;
  errorCount: number;
  pct: number;
  cumulativePct: number;
  isOverflow?: boolean;
  breakdown?: Record<string, number>;
  breakdownPct?: Record<string, number>;
}

export interface BaselineAppHistogramData {
  runId: string;
  label: string;
  totalSamples: number;
  minMs: number;
  avgMs: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  bins: HistogramBin[];
}

export interface AppHistogramData {
  appName: string;
  totalSamples: number;
  minMs: number;
  avgMs: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  effectiveMaxMs: number;
  hasOverflow: boolean;
  legendSeries?: LegendSeriesItem[];
  bins: HistogramBin[];
  baselines?: BaselineAppHistogramData[];
}

export interface DiagnosticHistogramPayload {
  runId: string;
  baselineRunIds?: string[];
  binMs: number;
  capMode: 'auto' | 'sla2x' | 'none';
  legendBy?: LegendByMode;
  apps: AppHistogramData[];
}

export interface ChartObservationPayload {
  provider: string;
  model: string;
  paragraphs: string[];
  updatedBy?: string;
  updatedAt?: string;
}

export interface SavedDiagnosticChart {
  chartId: string;
  runId: string;
  chartType: 'histogram' | 'chart-studio';
  title: string;
  scopeLabel: string;
  config: {
    binMs?: number;
    capMode?: 'auto' | 'sla2x' | 'none';
    layoutMode?: 'side-by-side' | 'grouped';
    yMode?: 'count' | 'pct';
    legendBy?: LegendByMode;
    baselineRunIds?: string[];
    selectedApp?: string;
    // chart-studio config fields (enables Edit in Chart Studio + Templates)
    axisScale?: 'shared' | 'independent';
    timeBucketSecs?: number;
    markType?: string;
    columns?: { id: string; kind: 'dimension' | 'measure'; agg?: string }[];
    rows?: { id: string; kind: 'dimension' | 'measure'; agg?: string }[];
    filterFields?: string[];
    colorField?: string | null;
    dimFilters?: Record<string, { mode: 'include' | 'exclude'; values: string[] }>;
    topN?: number;
    sortDir?: 'desc' | 'asc' | 'label';
    applyGlobalFilters?: boolean;
    selectedRunIds?: string[];
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: DiagnosticHistogramPayload | any;
  observation?: ChartObservationPayload | null;
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface OfflineReportPayload {
  version: 1;
  exportedAt: string;
  theme: 'dark' | 'light';
  selectedRunId: string;
  baselineRunIds: string[];
  runs: PerformanceTestRun[];
  scopedTimeSeries?: TelemetryPoint[] | null;
  scopedBaseTimeSeriesMap?: Record<string, TelemetryPoint[]>;
  scope: {
    appFilter: MultiFilterState;
    scenarioFilter: MultiFilterState;
    endpointFilter: MultiFilterState;
  };
  aiSummary?: {
    scopeKey: string;
    payload: OfflineAiSummaryPayload | null;
  } | null;
  diagnostics?: {
    enabled: boolean;
    charts: SavedDiagnosticChart[];
  } | null;
}

export const OFFLINE_DATA_PLACEHOLDER = '__PERF_DELTA_OFFLINE_DATA__';

let cachedPayload: OfflineReportPayload | null | undefined;

export function readOfflineReportPayload(): OfflineReportPayload | null {
  if (cachedPayload !== undefined) return cachedPayload;
  try {
    const el = document.getElementById('perf-delta-offline-data');
    if (!el) {
      cachedPayload = null;
      return null;
    }
    const raw = (el.textContent || '').trim();
    if (!raw || raw === OFFLINE_DATA_PLACEHOLDER) {
      cachedPayload = null;
      return null;
    }
    const parsed = JSON.parse(raw) as OfflineReportPayload;
    if (parsed && Array.isArray(parsed.runs) && parsed.runs.length > 0) {
      cachedPayload = parsed;
      return parsed;
    }
  } catch {
    // ignore malformed offline payload
  }
  cachedPayload = null;
  return null;
}
