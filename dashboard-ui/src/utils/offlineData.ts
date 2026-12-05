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

export type ThroughputUnitMode = 'bucket' | 'tps' | 'tpm';
export type ThroughputXMode = 'elapsed' | 'clock';
export type ThroughputChartStyle = 'line' | 'area' | 'bar';
export type ThroughputCompareMode = 'overlay' | 'side-by-side';

export interface ThroughputPoint {
  bucketIdx: number;
  elapsedSecs: number;
  label: string;
  count: number;
  tps: number;
  tpm: number;
  errorCount: number;
  breakdown?: Record<string, number>;
}

export interface BaselineAppThroughputData {
  runId: string;
  label: string;
  totalSamples: number;
  durationSecs: number;
  avgTps: number;
  peakTps: number;
  avgTpm: number;
  peakTpm: number;
  points: ThroughputPoint[];
}

export interface AppThroughputData {
  appName: string;
  totalSamples: number;
  durationSecs: number;
  avgTps: number;
  peakTps: number;
  avgTpm: number;
  peakTpm: number;
  legendSeries?: LegendSeriesItem[];
  points: ThroughputPoint[];
  baselines?: BaselineAppThroughputData[];
}

export interface DiagnosticThroughputPayload {
  runId: string;
  baselineRunIds?: string[];
  bucketSecs: number;
  xMode: ThroughputXMode;
  legendBy?: LegendByMode;
  apps: AppThroughputData[];
}

export type RtGranularityMode = 'aggregated' | 'raw';
export type RtMetricKey = 'avgMs' | 'p50Ms' | 'p90Ms' | 'p95Ms' | 'p99Ms' | 'maxMs';
export type RtLegendByMode = LegendByMode | 'status';
export type RtYCapMode = 'none' | 'p995';

export interface RtOverTimeBucketPoint {
  bucketIdx: number;
  elapsedSecs: number;
  label: string;
  count: number;
  errorCount: number;
  avgMs: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  breakdownP95?: Record<string, number>;
}

export interface RtRawScatterPoint {
  xSecs: number;
  label: string;
  rtMs: number;
  ok: boolean;
  tx: string;
  seriesKey: string;
}

export interface BaselineAppRtOverTimeData {
  runId: string;
  label: string;
  totalSamples: number;
  sampled: boolean;
  minMs: number;
  avgMs: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  p995Ms: number;
  maxMs: number;
  points: RtOverTimeBucketPoint[];
  rawPoints: RtRawScatterPoint[];
}

export interface AppRtOverTimeData {
  appName: string;
  totalSamples: number;
  sampled: boolean;
  minMs: number;
  avgMs: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  p995Ms: number;
  maxMs: number;
  legendSeries?: LegendSeriesItem[];
  points: RtOverTimeBucketPoint[];
  rawPoints: RtRawScatterPoint[];
  baselines?: BaselineAppRtOverTimeData[];
}

export interface DiagnosticRtOverTimePayload {
  runId: string;
  baselineRunIds?: string[];
  granularity: RtGranularityMode;
  bucketSecs: number;
  maxPoints: number;
  xMode: ThroughputXMode;
  legendBy?: RtLegendByMode;
  apps: AppRtOverTimeData[];
}

// Advanced Diagnostic Payloads (Latency Breakdown, Scalability, Percentile Profile, Errors Over Time, Top Bottlenecks, Network & Payload)
export type AdvancedDiagnosticKind =
  | 'latency-breakdown'
  | 'scalability'
  | 'percentiles'
  | 'errors-over-time'
  | 'top-bottlenecks'
  | 'network-payload';

export type BottleneckRankBy = 'time-impact' | 'p95' | 'errors';
export type NetworkUnitMode = 'kbps' | 'mbps' | 'kb_per_tx';

export interface BottleneckTxItem {
  label: string;
  count: number;
  errorCount: number;
  avgMs: number;
  p95Ms: number;
  totalTimeMs: number;
  totalTimeSec: number;
  timeSharePct: number;
  cumSharePct: number;
}

export interface BaselineTopBottlenecksData {
  runId: string;
  label: string;
  totalSamples: number;
  totalTimeSec: number;
  top3SharePct: number;
  top5SharePct: number;
  topEndpoint: string;
  items: BottleneckTxItem[];
}

export interface AppTopBottlenecksData {
  appName: string;
  totalSamples: number;
  totalTimeSec: number;
  top3SharePct: number;
  top5SharePct: number;
  topEndpoint: string;
  items: BottleneckTxItem[];
  baselines?: BaselineTopBottlenecksData[];
}

export interface DiagnosticTopBottlenecksPayload {
  kind: 'top-bottlenecks';
  runId: string;
  baselineRunIds?: string[];
  rankBy: BottleneckRankBy;
  topN: number;
  apps: AppTopBottlenecksData[];
}

export interface NetworkPayloadPoint {
  label: string;
  count: number;
  rxKbPerSec: number;
  txKbPerSec: number;
  rxMbPerSec: number;
  txMbPerSec: number;
  avgRxKbPerTx: number;
  avgTxKbPerTx: number;
}

export interface BaselineNetworkPayloadData {
  runId: string;
  label: string;
  totalSamples: number;
  totalRxMb: number;
  totalTxMb: number;
  avgRxKbPerSec: number;
  peakRxKbPerSec: number;
  avgRxKbPerTx: number;
  avgTxKbPerTx: number;
  points: NetworkPayloadPoint[];
}

export interface AppNetworkPayloadData {
  appName: string;
  totalSamples: number;
  totalRxMb: number;
  totalTxMb: number;
  avgRxKbPerSec: number;
  peakRxKbPerSec: number;
  avgRxKbPerTx: number;
  avgTxKbPerTx: number;
  points: NetworkPayloadPoint[];
  baselines?: BaselineNetworkPayloadData[];
}

export interface DiagnosticNetworkPayloadPayload {
  kind: 'network-payload';
  runId: string;
  baselineRunIds?: string[];
  bucketSecs: number;
  xMode: ThroughputXMode;
  apps: AppNetworkPayloadData[];
}

export interface LatencyBreakdownPoint {
  label: string;
  count: number;
  connectMs: number;
  ttfbMs: number;
  downloadMs: number;
  totalMs: number;
}

export interface BaselineLatencyBreakdownData {
  runId: string;
  label: string;
  totalSamples: number;
  avgTotalMs: number;
  avgConnectMs: number;
  avgTtfbMs: number;
  avgDownloadMs: number;
  connectPct: number;
  ttfbPct: number;
  downloadPct: number;
  points: LatencyBreakdownPoint[];
}

export interface AppLatencyBreakdownData {
  appName: string;
  totalSamples: number;
  avgTotalMs: number;
  avgConnectMs: number;
  avgTtfbMs: number;
  avgDownloadMs: number;
  connectPct: number;
  ttfbPct: number;
  downloadPct: number;
  points: LatencyBreakdownPoint[];
  baselines?: BaselineLatencyBreakdownData[];
}

export interface DiagnosticLatencyBreakdownPayload {
  kind: 'latency-breakdown';
  runId: string;
  baselineRunIds?: string[];
  viewMode: 'over-time' | 'by-transaction';
  bucketSecs: number;
  xMode: ThroughputXMode;
  apps: AppLatencyBreakdownData[];
}

export interface ScalabilityPoint {
  label: string;
  activeVus: number;
  tps: number;
  p95Ms: number;
  p50Ms: number;
  errRatePct: number;
  count: number;
}

export interface BaselineScalabilityData {
  runId: string;
  label: string;
  peakVus: number;
  peakTps: number;
  peakP95Ms: number;
  points: ScalabilityPoint[];
}

export interface AppScalabilityData {
  appName: string;
  totalSamples: number;
  peakVus: number;
  peakTps: number;
  peakP95Ms: number;
  points: ScalabilityPoint[];
  baselines?: BaselineScalabilityData[];
}

export interface DiagnosticScalabilityPayload {
  kind: 'scalability';
  runId: string;
  baselineRunIds?: string[];
  bucketSecs: number;
  xAxisMode: 'vus' | 'time';
  apps: AppScalabilityData[];
}

export interface PercentileProfilePoint {
  pctLabel: string;
  ms: number;
}

export interface BaselinePercentileProfileData {
  runId: string;
  label: string;
  totalSamples: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  p999Ms: number;
  points: PercentileProfilePoint[];
}

export interface AppPercentileProfileData {
  appName: string;
  totalSamples: number;
  minMs: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  p999Ms: number;
  maxMs: number;
  tailRatio: number;
  points: PercentileProfilePoint[];
  baselines?: BaselinePercentileProfileData[];
}

export interface DiagnosticPercentilesPayload {
  kind: 'percentiles';
  runId: string;
  baselineRunIds?: string[];
  apps: AppPercentileProfileData[];
}

export interface ErrorStatusSeriesItem {
  key: string;
  code: string;
  label: string;
  color: string;
}

export interface ErrorsOverTimePoint {
  label: string;
  totalCount: number;
  errorCount: number;
  errorRatePct: number;
  byStatus: Record<string, number>;
}

export interface BaselineErrorsOverTimeData {
  runId: string;
  label: string;
  totalSamples: number;
  totalErrors: number;
  errorRatePct: number;
  points: ErrorsOverTimePoint[];
}

export interface AppErrorsOverTimeData {
  appName: string;
  totalSamples: number;
  totalErrors: number;
  errorRatePct: number;
  peakErrRatePct: number;
  topStatusCode: string;
  statusSeries: ErrorStatusSeriesItem[];
  points: ErrorsOverTimePoint[];
  baselines?: BaselineErrorsOverTimeData[];
}

export interface DiagnosticErrorsOverTimePayload {
  kind: 'errors-over-time';
  runId: string;
  baselineRunIds?: string[];
  bucketSecs: number;
  xMode: ThroughputXMode;
  apps: AppErrorsOverTimeData[];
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
  chartType:
    | 'histogram'
    | 'throughput'
    | 'rt-over-time'
    | 'latency-breakdown'
    | 'scalability'
    | 'percentiles'
    | 'errors-over-time'
    | 'top-bottlenecks'
    | 'network-payload'
    | 'chart-studio';
  title: string;
  scopeLabel: string;
  config: {
    binMs?: number;
    capMode?: 'auto' | 'sla2x' | 'none';
    layoutMode?: 'side-by-side' | 'grouped';
    yMode?: 'count' | 'pct';
    legendBy?: RtLegendByMode;
    baselineRunIds?: string[];
    selectedApp?: string;
    // throughput diagnostic config fields
    bucketSecs?: number;
    unitMode?: ThroughputUnitMode;
    xMode?: ThroughputXMode;
    chartStyle?: ThroughputChartStyle;
    compareMode?: ThroughputCompareMode;
    // rt-over-time diagnostic config fields
    granularity?: RtGranularityMode;
    metrics?: RtMetricKey[];
    maxPoints?: number;
    yCapMode?: RtYCapMode;
    // advanced diagnostic config fields
    viewMode?: 'over-time' | 'by-transaction';
    xAxisMode?: 'vus' | 'time';
    scaleMode?: 'linear' | 'log';
    rankBy?: BottleneckRankBy;
    netUnitMode?: NetworkUnitMode;
    netMark?: 'area' | 'line';
    // chart-studio config fields (enables Edit in Chart Studio + Templates)
    axisScale?: 'shared' | 'independent';
    combineMeasures?: boolean;
    showSlaLine?: boolean;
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
  themePreset?: string;
  darkThemePreset?: string;
  lightThemePreset?: string;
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
