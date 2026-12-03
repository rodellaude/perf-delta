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

export interface HistogramBin {
  binStart: number;
  binEnd: number | null;
  label: string;
  count: number;
  errorCount: number;
  pct: number;
  cumulativePct: number;
  isOverflow?: boolean;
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
  bins: HistogramBin[];
  baselines?: BaselineAppHistogramData[];
}

export interface DiagnosticHistogramPayload {
  runId: string;
  baselineRunIds?: string[];
  binMs: number;
  capMode: 'auto' | 'sla2x' | 'none';
  apps: AppHistogramData[];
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
    histogram: DiagnosticHistogramPayload | null;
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
