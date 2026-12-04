import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeftRight,
  BarChart2,
  BarChart3,
  Camera,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Download,
  Filter,
  FlaskConical,
  GripVertical,
  Layers,
  LineChart as LineChartIcon,
  Loader2,
  PlusCircle,
  RotateCcw,
  ScatterChart as ScatterChartIcon,
  Search,
  Sparkles,
  TrendingUp,
  X,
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
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
  ZAxis,
} from 'recharts';
import { PerformanceTestRun } from '../types/performance';
import { copyChartContainerAsPng } from '../utils/chartExport';
import { SavedDiagnosticChart } from '../utils/offlineData';

type StudioChartType = 'grouped-bar' | 'stacked-bar' | 'line' | 'area' | 'scatter';
type StudioAgg = 'p95' | 'avg' | 'p50' | 'p90' | 'p99' | 'max' | 'min' | 'sum' | 'count';

interface FieldDef {
  id: string;
  label: string;
  kind: 'dimension' | 'measure';
  defaultAgg?: StudioAgg;
  supportsAgg?: boolean;
  unit?: string;
}

interface ShelfPill {
  id: string;
  kind: 'dimension' | 'measure';
  agg?: StudioAgg;
}

const DIMENSIONS: FieldDef[] = [
  { id: 'run_id', label: 'Test ID', kind: 'dimension' },
  { id: 'app_name', label: 'Application', kind: 'dimension' },
  { id: 'scenario', label: 'Scenario', kind: 'dimension' },
  { id: 'transaction', label: 'Transaction', kind: 'dimension' },
  { id: 'response_code', label: 'HTTP Status', kind: 'dimension' },
  { id: 'success', label: 'Pass / Fail', kind: 'dimension' },
  { id: 'time_bucket', label: 'Time Bucket', kind: 'dimension' },
  { id: 'rt_bin', label: 'Response Time Bin (ms)', kind: 'dimension' },
];

const MEASURES: FieldDef[] = [
  { id: 'tx_count', label: 'Transaction Count', kind: 'measure', defaultAgg: 'count', supportsAgg: false, unit: 'tx' },
  { id: 'elapsed', label: 'Response Time (ms)', kind: 'measure', defaultAgg: 'p95', supportsAgg: true, unit: 'ms' },
  { id: 'error_rate', label: 'Error Rate (%)', kind: 'measure', defaultAgg: 'avg', supportsAgg: false, unit: '%' },
  { id: 'error_count', label: 'Error Count', kind: 'measure', defaultAgg: 'sum', supportsAgg: false, unit: 'err' },
  { id: 'bytes', label: 'Bytes Received', kind: 'measure', defaultAgg: 'avg', supportsAgg: true, unit: 'B' },
  { id: 'sent_bytes', label: 'Bytes Sent', kind: 'measure', defaultAgg: 'avg', supportsAgg: true, unit: 'B' },
  { id: 'latency', label: 'Server Latency (TTFB)', kind: 'measure', defaultAgg: 'p95', supportsAgg: true, unit: 'ms' },
  { id: 'connect', label: 'Connect Time (ms)', kind: 'measure', defaultAgg: 'p95', supportsAgg: true, unit: 'ms' },
  { id: 'active_vus', label: 'Active VUs', kind: 'measure', defaultAgg: 'max', supportsAgg: false, unit: 'VUs' },
];

const ALL_FIELDS: Record<string, FieldDef> = Object.fromEntries(
  [...DIMENSIONS, ...MEASURES].map((f) => [f.id, f])
);

const FILTERABLE_DIM_IDS = new Set([
  'run_id',
  'app_name',
  'scenario',
  'transaction',
  'response_code',
  'success',
]);

interface DimFilterRule {
  mode: 'include' | 'exclude';
  values: string[];
}

const AGG_OPTIONS: { id: StudioAgg; label: string }[] = [
  { id: 'p95', label: 'P95' },
  { id: 'avg', label: 'Avg' },
  { id: 'p50', label: 'P50' },
  { id: 'p90', label: 'P90' },
  { id: 'p99', label: 'P99' },
  { id: 'max', label: 'Max' },
  { id: 'min', label: 'Min' },
  { id: 'sum', label: 'Sum' },
  { id: 'count', label: 'Count' },
];

interface StudioSeries {
  key: string;
  label: string;
  color: string;
}

interface StudioScatterPoint {
  x: number;
  y: number;
  label: string;
  seriesKey: string;
  seriesLabel: string;
  samples: number;
}

interface HorizontalTrack {
  key: string;
  label: string;
  subtitle: string;
  unit: string;
  maxVal: number;
}

interface HorizontalGridRow {
  rowKey: string;
  cols: string[];
  trackValues: Record<string, Record<string, number>>;
}

interface VerticalBand {
  bandKey: string;
  bandLabel: string;
  unit: string;
  maxVal: number;
  panels: { panelKey: string; rows: Record<string, string | number>[] }[];
}

interface StudioQueryResult {
  layout: 'scatter' | 'horizontal-grid' | 'vertical-charts';
  mode: StudioChartType;
  series: StudioSeries[];
  // scatter
  xLabel?: string;
  yLabel?: string;
  panels?: { panelKey: string; points: StudioScatterPoint[] }[];
  // horizontal-grid
  rowDimHeaders?: string[];
  isFacetTracks?: boolean;
  tracks?: HorizontalTrack[];
  gridRows?: HorizontalGridRow[];
  // vertical-charts
  isFacetBands?: boolean;
  hasColPanes?: boolean;
  rowBands?: VerticalBand[];
  // common
  rawRows: Record<string, string | number>[];
  generatedSql: string;
  elapsedMs: number;
}

interface ChartStudioViewProps {
  vaultRuns: PerformanceTestRun[];
  currentRun: PerformanceTestRun;
  baselineRuns: PerformanceTestRun[];
  theme: 'dark' | 'light';
  onChartSaved?: (chart: SavedDiagnosticChart, nextShowInReport: boolean) => void;
  onOpenCustomCharts?: () => void;
}

function shortRunCode(r: PerformanceTestRun): string {
  const m = r.name.match(/#([^\s]+)$/);
  return m ? `#${m[1]}` : `#${r.id.replace(/^vault-[a-z]+-/i, '')}`;
}

function fmtAxisNum(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(v / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k`;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function fmtBarVal(v: number, unit: string): string {
  const numStr = Number.isInteger(v) ? v.toLocaleString() : v.toLocaleString(undefined, { maximumFractionDigits: 1 });
  if (unit === 'ms') return `${numStr} ms`;
  if (unit === '%') return `${numStr}%`;
  return numStr;
}

function computeNiceCeiling(rawMax: number): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 10;
  const target = rawMax * 1.1;
  const exp = Math.floor(Math.log10(target));
  const base = Math.pow(10, exp);
  const frac = target / base;
  let nice = 10;
  if (frac <= 1) nice = 1;
  else if (frac <= 2) nice = 2;
  else if (frac <= 2.5) nice = 2.5;
  else if (frac <= 4) nice = 4;
  else if (frac <= 5) nice = 5;
  else if (frac <= 8) nice = 8;
  return nice * base;
}

/** Wrap a long identifier (with spaces, underscores, or hyphens) into up to maxLines lines */
function wrapLabelLines(text: string, maxChars: number, maxLines = 2): string[] {
  const str = String(text || '').trim();
  if (!str) return [''];
  if (str.length <= maxChars || maxLines <= 1) {
    return [str.length > maxChars ? `${str.slice(0, Math.max(4, maxChars - 1))}…` : str];
  }
  const lines: string[] = [];
  let remaining = str;
  while (remaining.length > 0 && lines.length < maxLines) {
    if (remaining.length <= maxChars) {
      lines.push(remaining);
      remaining = '';
      break;
    }
    if (lines.length === maxLines - 1) {
      lines.push(`${remaining.slice(0, Math.max(4, maxChars - 1))}…`);
      remaining = '';
      break;
    }
    // Prefer breaking at space, underscore, hyphen, or slash near maxChars
    let splitIdx = -1;
    for (let i = Math.min(maxChars, remaining.length - 1); i >= Math.floor(maxChars * 0.45); i--) {
      const ch = remaining[i];
      if (ch === ' ' || ch === '_' || ch === '-' || ch === '/') {
        splitIdx = ch === ' ' ? i : i + 1;
        break;
      }
    }
    if (splitIdx <= 0) splitIdx = maxChars;
    lines.push(remaining.slice(0, splitIdx).trimEnd());
    remaining = remaining.slice(splitIdx).trimStart();
  }
  return lines;
}

export const ChartStudioView: React.FC<ChartStudioViewProps> = ({
  vaultRuns,
  currentRun,
  baselineRuns,
  theme,
  onChartSaved,
  onOpenCustomCharts,
}) => {
  const [chartType, setChartType] = useState<StudioChartType>('grouped-bar');
  const [axisScale, setAxisScale] = useState<'shared' | 'independent'>('shared');
  const [selectedRunIds, setSelectedRunIds] = useState<string[]>(() => {
    const init = [
      currentRun.id,
      ...baselineRuns.map((b) => b.id),
    ].filter((id, idx, arr) => id && arr.indexOf(id) === idx);
    return init.length > 0 ? init : vaultRuns.slice(0, 2).map((r) => r.id);
  });

  // True Tableau Shelves: Columns & Rows both accept Dimensions and/or Measures
  const [columns, setColumns] = useState<ShelfPill[]>([
    { id: 'tx_count', kind: 'measure', agg: 'count' },
  ]);
  const [rows, setRows] = useState<ShelfPill[]>([
    { id: 'scenario', kind: 'dimension' },
    { id: 'transaction', kind: 'dimension' },
  ]);
  const [colorField, setColorField] = useState<string | null>('run_id');
  const [filterFields, setFilterFields] = useState<string[]>([]);

  // Query options
  const [binMs, setBinMs] = useState<number>(250);
  const [timeBucketSecs, setTimeBucketSecs] = useState<number>(60);
  const [topN, setTopN] = useState<number>(15);
  const [sortDir, setSortDir] = useState<'desc' | 'asc' | 'label'>('desc');
  const [applyGlobalFilters, setApplyGlobalFilters] = useState<boolean>(true);

  // Drag state
  const [dragOverShelf, setDragOverShelf] = useState<'columns' | 'rows' | 'filters' | 'color' | null>(null);

  // Inline Dimension Pill Filter state
  const [dimValues, setDimValues] = useState<Record<string, string[]>>({});
  const [dimFilters, setDimFilters] = useState<Record<string, DimFilterRule>>({});
  const [openFilterKey, setOpenFilterKey] = useState<string | null>(null);
  const [filterSearch, setFilterSearch] = useState<string>('');
  const popoverRef = useRef<HTMLDivElement>(null);

  // Results & UI state
  const [result, setResult] = useState<StudioQueryResult | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [hiddenSeries, setHiddenSeries] = useState<Set<string>>(new Set());
  const [showDataDrawer, setShowDataDrawer] = useState<boolean>(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'downloaded'>('idle');
  const [showSaveBar, setShowSaveBar] = useState<boolean>(false);
  const [customChartTitle, setCustomChartTitle] = useState<string>('');
  const [savingChart, setSavingChart] = useState<boolean>(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const chartAreaRef = useRef<HTMLDivElement>(null);
  const [chartWidth, setChartWidth] = useState<number>(920);
  const [hoveredGridRow, setHoveredGridRow] = useState<{
    row: HorizontalGridRow;
    x: number;
    y: number;
  } | null>(null);

  const isLight = theme === 'light';
  const gridStroke = isLight ? '#E2E8F0' : '#1F2937';
  const tickFill = isLight ? '#475569' : '#9CA3AF';
  const primaryTextFill = isLight ? '#0F172A' : '#E5E7EB';
  const mutedTextFill = isLight ? '#64748B' : '#9CA3AF';

  // Observe chart area width for responsive SVG Horizontal Tableau Grid
  useEffect(() => {
    const el = chartAreaRef.current;
    if (!el) return;
    const update = () => {
      const w = Math.floor(el.getBoundingClientRect().width) - 24;
      if (w > 320) setChartWidth(w);
    };
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
  }, []);

  // Sync selectedRunIds whenever top-bar Current Run or Baselines change
  const globalRunIds = useMemo(() => {
    const ids = [
      currentRun.source === 'duckdb-vault' ? currentRun.id : '',
      ...baselineRuns.filter((b) => b.source === 'duckdb-vault').map((b) => b.id),
    ].filter((id, idx, arr) => id && arr.indexOf(id) === idx);
    return ids.length > 0 ? ids : vaultRuns.slice(0, 2).map((r) => r.id);
  }, [currentRun.id, currentRun.source, baselineRuns, vaultRuns]);

  const globalRunSig = globalRunIds.join('|');
  const prevGlobalRunSig = useRef<string>(globalRunSig);

  useEffect(() => {
    if (prevGlobalRunSig.current !== globalRunSig) {
      prevGlobalRunSig.current = globalRunSig;
      setSelectedRunIds(globalRunIds);
    } else if (selectedRunIds.length === 0 && globalRunIds.length > 0) {
      setSelectedRunIds(globalRunIds);
    }
  }, [globalRunSig, globalRunIds, selectedRunIds.length]);

  // Close inline pill filter popover on outside click or Escape
  useEffect(() => {
    if (!openFilterKey) return;
    const onDown = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setOpenFilterKey(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenFilterKey(null);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [openFilterKey]);

  // Fetch distinct values for filterable dimensions
  useEffect(() => {
    if (selectedRunIds.length === 0) {
      setDimValues({});
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    fetch('/api/chart-studio/values', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runIds: selectedRunIds, applyGlobalFilters }),
      signal: controller.signal,
    })
      .then((r) => r.json())
      .then((d) => {
        if (!cancelled && d.ok && d.values) {
          setDimValues(d.values);
          const validRunLabels = new Set<string>(Array.isArray(d.values.run_id) ? d.values.run_id : []);
          setDimFilters((prev) => {
            const rule = prev.run_id;
            if (!rule) return prev;
            const kept = rule.values.filter((v) => validRunLabels.has(v));
            if (kept.length === rule.values.length) return prev;
            const copy = { ...prev };
            if (kept.length === 0) delete copy.run_id;
            else copy.run_id = { ...rule, values: kept };
            return copy;
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [selectedRunIds, applyGlobalFilters]);

  // Auto-clear dimension filters when pill is removed from all shelves
  const activeDimIdsSig = useMemo(() => {
    const ids = new Set<string>();
    for (const p of columns) if (p.kind === 'dimension') ids.add(p.id);
    for (const p of rows) if (p.kind === 'dimension') ids.add(p.id);
    for (const fid of filterFields) ids.add(fid);
    if (colorField) ids.add(colorField);
    return [...ids].sort().join('|');
  }, [columns, rows, filterFields, colorField]);

  useEffect(() => {
    const active = new Set(activeDimIdsSig ? activeDimIdsSig.split('|') : []);
    setDimFilters((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => active.has(k))) return prev;
      const next: Record<string, DimFilterRule> = {};
      for (const k of keys) if (active.has(k)) next[k] = prev[k];
      return next;
    });
  }, [activeDimIdsSig]);

  const shelvesSig = useMemo(
    () => JSON.stringify({ columns, rows, colorField, dimFilters }),
    [columns, rows, colorField, dimFilters]
  );

  // Execute unified DuckDB query
  useEffect(() => {
    if (columns.length === 0 || rows.length === 0 || selectedRunIds.length === 0) {
      setResult(null);
      setError(null);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    const runQuery = async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch('/api/chart-studio/query', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            runIds: selectedRunIds,
            chartType,
            columns,
            rows,
            colorField,
            binMs,
            timeBucketSecs,
            topN,
            sortDir,
            applyGlobalFilters,
            filters: dimFilters,
          }),
          signal: controller.signal,
        });
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok || !data.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        setResult(data as StudioQueryResult);
        setHiddenSeries(new Set());
        setHoveredGridRow(null);
      } catch (err: unknown) {
        if (cancelled) return;
        if ((err as { name?: string })?.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Query failed.');
        setResult(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    runQuery();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    selectedRunIds,
    chartType,
    shelvesSig,
    binMs,
    timeBucketSecs,
    topN,
    sortDir,
    applyGlobalFilters,
  ]);

  const addPillToShelf = (shelf: 'columns' | 'rows' | 'filters' | 'color', fieldId: string) => {
    const def = ALL_FIELDS[fieldId];
    if (!def) return;
    setError(null);

    if (shelf === 'filters') {
      if (def.kind !== 'dimension' || !FILTERABLE_DIM_IDS.has(fieldId)) {
        setError('Filters accepts categorical Dimensions (Test ID, Application, Scenario, Transaction, HTTP Status, Pass / Fail).');
        return;
      }
      setFilterFields((prev) => {
        const existingIdx = prev.indexOf(fieldId);
        const targetIdx = existingIdx >= 0 ? existingIdx : prev.length;
        setFilterSearch('');
        setOpenFilterKey(`filters:${fieldId}:${targetIdx}`);
        return existingIdx >= 0 ? prev : [...prev, fieldId];
      });
      return;
    }

    if (shelf === 'color') {
      if (def.kind !== 'dimension') {
        setError('Color / Legend requires a Dimension (blue pill).');
        return;
      }
      setColorField(fieldId);
      return;
    }

    const setter = shelf === 'columns' ? setColumns : setRows;
    setter((prev) => {
      if (def.kind === 'dimension') {
        if (prev.some((p) => p.kind === 'dimension' && p.id === fieldId)) return prev;
        const dimCount = prev.filter((p) => p.kind === 'dimension').length;
        if (dimCount >= 3) {
          setError(`${shelf === 'columns' ? 'Columns' : 'Rows'} supports up to 3 Dimensions.`);
          return prev;
        }
        return [...prev, { id: fieldId, kind: 'dimension' }];
      }
      const measCount = prev.filter((p) => p.kind === 'measure').length;
      if (measCount >= 3) {
        setError(`${shelf === 'columns' ? 'Columns' : 'Rows'} supports up to 3 Measures.`);
        return prev;
      }
      const defaultAgg = def.defaultAgg || 'avg';
      // Allow same measure with different agg, or skip exact duplicate
      if (prev.some((p) => p.kind === 'measure' && p.id === fieldId && (p.agg || 'avg') === defaultAgg)) {
        return prev;
      }
      return [...prev, { id: fieldId, kind: 'measure', agg: defaultAgg }];
    });
  };

  const moveShelfPill = (shelf: 'columns' | 'rows', idx: number, dir: -1 | 1) => {
    const setter = shelf === 'columns' ? setColumns : setRows;
    setter((prev) => {
      const target = idx + dir;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const removeShelfPill = (shelf: 'columns' | 'rows', idx: number, filterKey: string) => {
    if (openFilterKey === filterKey) setOpenFilterKey(null);
    const setter = shelf === 'columns' ? setColumns : setRows;
    setter((prev) => prev.filter((_, i) => i !== idx));
  };

  const updateMeasureAgg = (shelf: 'columns' | 'rows', idx: number, agg: StudioAgg) => {
    const setter = shelf === 'columns' ? setColumns : setRows;
    setter((prev) => prev.map((p, i) => (i === idx ? { ...p, agg } : p)));
  };

  const handleDrop = (shelf: 'columns' | 'rows' | 'filters' | 'color', e: React.DragEvent) => {
    e.preventDefault();
    setDragOverShelf(null);
    const fieldId = e.dataTransfer.getData('text/plain');
    if (fieldId) addPillToShelf(shelf, fieldId);
  };

  const swapColumnsAndRows = () => {
    setOpenFilterKey(null);
    const prevCols = columns;
    setColumns(rows);
    setRows(prevCols);
  };

  const applyRecipe = (
    recipe: 'scen-p95' | 'scen-tx-horiz' | 'dual-axis' | 'rt-hist' | 'scatter-bytes'
  ) => {
    setError(null);
    setOpenFilterKey(null);
    if (recipe === 'scen-p95') {
      setChartType('grouped-bar');
      setColumns([{ id: 'scenario', kind: 'dimension' }]);
      setRows([{ id: 'elapsed', kind: 'measure', agg: 'p95' }]);
      setColorField('run_id');
    } else if (recipe === 'scen-tx-horiz') {
      setChartType('grouped-bar');
      setColumns([{ id: 'tx_count', kind: 'measure', agg: 'count' }]);
      setRows([
        { id: 'scenario', kind: 'dimension' },
        { id: 'transaction', kind: 'dimension' },
      ]);
      setColorField('run_id');
    } else if (recipe === 'dual-axis') {
      setChartType('grouped-bar');
      setColumns([
        { id: 'elapsed', kind: 'measure', agg: 'p95' },
        { id: 'tx_count', kind: 'measure', agg: 'count' },
      ]);
      setRows([
        { id: 'scenario', kind: 'dimension' },
        { id: 'transaction', kind: 'dimension' },
      ]);
      setColorField('run_id');
    } else if (recipe === 'rt-hist') {
      setChartType('stacked-bar');
      setColumns(
        selectedRunIds.length > 1
          ? [
              { id: 'run_id', kind: 'dimension' },
              { id: 'rt_bin', kind: 'dimension' },
            ]
          : [{ id: 'rt_bin', kind: 'dimension' }]
      );
      setRows([{ id: 'tx_count', kind: 'measure', agg: 'count' }]);
      setColorField('scenario');
    } else if (recipe === 'scatter-bytes') {
      setChartType('scatter');
      setColumns([{ id: 'bytes', kind: 'measure', agg: 'avg' }]);
      setRows([{ id: 'elapsed', kind: 'measure', agg: 'p95' }]);
      setColorField('scenario');
    }
  };

  const toggleRunId = (id: string) => {
    setSelectedRunIds((prev) => {
      if (prev.includes(id)) {
        return prev.length > 1 ? prev.filter((x) => x !== id) : prev;
      }
      return [...prev, id];
    });
  };

  const visibleSeries = useMemo(
    () => (result?.series || []).filter((s) => !hiddenSeries.has(s.key)),
    [result, hiddenSeries]
  );

  const hasRtBin = useMemo(
    () => [...columns, ...rows].some((p) => p.id === 'rt_bin'),
    [columns, rows]
  );

  const timeBucketShortLabel = timeBucketSecs < 60 ? `${timeBucketSecs}s` : `${Math.round(timeBucketSecs / 60)}m`;

  const showAxisScaleToggle = useMemo(() => {
    if (!result) return false;
    if (result.layout === 'horizontal-grid') {
      return Boolean(result.isFacetTracks && (result.tracks?.length || 0) > 1);
    }
    if (result.layout === 'vertical-charts') {
      return Boolean(
        (result.isFacetBands && (result.rowBands?.length || 0) > 1) ||
          (result.hasColPanes && (result.rowBands?.[0]?.panels?.length || 0) > 1)
      );
    }
    return false;
  }, [result]);

  const chartTitle = useMemo(() => {
    const fmtPills = (list: ShelfPill[]) =>
      list
        .map((p) => {
          const def = ALL_FIELDS[p.id];
          if (!def) return p.id;
          if (def.id === 'time_bucket') return `${def.label} (${timeBucketShortLabel})`;
          return def.kind === 'measure' && def.supportsAgg && p.agg
            ? `${p.agg.toUpperCase()} ${def.label}`
            : def.label;
        })
        .join(' › ');
    if (columns.length === 0 || rows.length === 0) {
      return 'Drop Dimensions & Measures onto Columns and Rows to build a chart';
    }
    const cTxt = fmtPills(columns);
    const rTxt = fmtPills(rows);
    return `Columns: ${cTxt}  |  Rows: ${rTxt}${colorField ? `  ·  Color: ${ALL_FIELDS[colorField]?.label}` : ''}`;
  }, [columns, rows, colorField, timeBucketShortLabel]);

  const handleCopyPng = async () => {
    const res = await copyChartContainerAsPng(chartAreaRef.current, chartTitle, theme);
    if (res === 'copied' || res === 'downloaded') {
      setCopyState(res);
      window.setTimeout(() => setCopyState('idle'), 1800);
    }
  };

  const handleExportCsv = () => {
    if (!result || result.rawRows.length === 0) return;
    const cols = Object.keys(result.rawRows[0]);
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = [cols.join(','), ...result.rawRows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Perf-Delta_ChartStudio.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSaveToCustomCharts = async () => {
    if (!result || savingChart) return;
    setSavingChart(true);
    setSaveError(null);
    setSaveMessage(null);
    try {
      const finalTitle = customChartTitle.trim() || chartTitle;
      const res = await fetch('/api/diagnostic-charts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runId: currentRun.id,
          chartType: 'chart-studio',
          title: finalTitle,
          scopeLabel: chartTitle,
          config: {
            axisScale,
            timeBucketSecs,
            binMs,
            markType: chartType,
          },
          data: result,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok || !data.chart) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      onChartSaved?.(data.chart as SavedDiagnosticChart, data.showInReport !== false);
      setShowSaveBar(false);
      setCustomChartTitle('');
      setSaveMessage(`Added "${finalTitle}" to Custom Charts`);
      window.setTimeout(() => setSaveMessage(null), 5000);
    } catch (err: unknown) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save chart.');
    } finally {
      setSavingChart(false);
    }
  };

  const updateDimFilter = (dimId: string, next: DimFilterRule | null) => {
    setDimFilters((prev) => {
      const copy = { ...prev };
      if (!next) delete copy[dimId];
      else copy[dimId] = next;
      return copy;
    });
  };

  const renderPillElement = (
    pill: ShelfPill,
    shelf: 'columns' | 'rows' | 'filters' | 'color',
    idx: number,
    totalInShelf: number
  ) => {
    const def = ALL_FIELDS[pill.id];
    if (!def) return null;
    const filterKey = `${shelf}:${pill.id}:${idx}`;
    const showAggSelect = def.kind === 'measure' && def.supportsAgg && shelf !== 'color' && shelf !== 'filters';
    const isFilterableDim = def.kind === 'dimension' && FILTERABLE_DIM_IDS.has(def.id);
    const rule = dimFilters[def.id];
    const activeCount = rule?.values.length ?? 0;
    const isPopoverOpen = isFilterableDim && openFilterKey === filterKey;
    const options = dimValues[def.id] || [];
    const filteredOptions = filterSearch.trim()
      ? options.filter((o) => o.toLowerCase().includes(filterSearch.trim().toLowerCase()))
      : options;

    const filterChipLabel =
      activeCount === 0
        ? 'All'
        : rule?.mode === 'exclude'
        ? `Excl. ${activeCount}`
        : rule && activeCount === 1 && rule.values[0].length <= 12
        ? rule.values[0]
        : `${activeCount}`;

    const showReorder = (shelf === 'columns' || shelf === 'rows') && totalInShelf > 1;

    return (
      <div key={filterKey} className="relative inline-flex items-center">
        <div
          className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-semibold ${
            def.kind === 'dimension'
              ? 'border-[#06B6D4]/45 bg-[#06B6D4]/15 text-[#22D3EE]'
              : 'border-[#10B981]/45 bg-[#10B981]/15 text-[#34D399]'
          }`}
        >
          {showReorder && (shelf === 'columns' || shelf === 'rows') && idx > 0 && (
            <button
              type="button"
              onClick={() => moveShelfPill(shelf, idx, -1)}
              className="rounded p-0.5 opacity-70 hover:bg-black/25 hover:opacity-100"
              title="Move left"
            >
              <ChevronLeft className="h-2.5 w-2.5" />
            </button>
          )}
          {showAggSelect && (shelf === 'columns' || shelf === 'rows') && (
            <select
              value={pill.agg || def.defaultAgg || 'avg'}
              onChange={(e) => updateMeasureAgg(shelf, idx, e.target.value as StudioAgg)}
              className="rounded bg-[#0B0F19]/80 px-1 py-0.5 text-[10px] font-bold uppercase text-[#34D399] focus:outline-none"
            >
              {AGG_OPTIONS.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
          )}
          <span>{def.label}</span>
          {def.id === 'time_bucket' && (
            <select
              value={timeBucketSecs}
              onChange={(e) => setTimeBucketSecs(Number(e.target.value))}
              onClick={(e) => e.stopPropagation()}
              className="rounded bg-[#0B0F19]/80 px-1 py-0.5 text-[10px] font-bold text-[#22D3EE] focus:outline-none"
              title="Time bucket granularity"
            >
              <option value={5}>5s</option>
              <option value={10}>10s</option>
              <option value={15}>15s</option>
              <option value={30}>30s</option>
              <option value={60}>1m</option>
              <option value={300}>5m</option>
            </select>
          )}
          {isFilterableDim && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setFilterSearch('');
                setOpenFilterKey((cur) => (cur === filterKey ? null : filterKey));
              }}
              className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-bold transition-colors ${
                activeCount > 0 && rule?.mode === 'exclude'
                  ? 'bg-[#F59E0B]/25 text-[#FBBF24]'
                  : activeCount > 0
                  ? 'bg-[#06B6D4]/30 text-[#F9FAFB]'
                  : 'bg-[#0B0F19]/80 text-[#22D3EE] hover:bg-[#0B0F19]'
              }`}
              title={`Filter ${def.label} values`}
            >
              <span className="max-w-[90px] truncate">{filterChipLabel}</span>
              <ChevronDown className="h-2.5 w-2.5 shrink-0" />
            </button>
          )}
          {showReorder && (shelf === 'columns' || shelf === 'rows') && idx < totalInShelf - 1 && (
            <button
              type="button"
              onClick={() => moveShelfPill(shelf, idx, 1)}
              className="rounded p-0.5 opacity-70 hover:bg-black/25 hover:opacity-100"
              title="Move right"
            >
              <ChevronRight className="h-2.5 w-2.5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              if (shelf === 'color') {
                if (openFilterKey === filterKey) setOpenFilterKey(null);
                setColorField(null);
              } else if (shelf === 'filters') {
                if (openFilterKey === filterKey) setOpenFilterKey(null);
                setFilterFields((prev) => prev.filter((id) => id !== pill.id));
                updateDimFilter(pill.id, null);
              } else {
                removeShelfPill(shelf, idx, filterKey);
              }
            }}
            className="ml-0.5 rounded p-0.5 hover:bg-black/20"
            title="Remove field"
          >
            <X className="h-3 w-3" />
          </button>
        </div>

        {/* Inline Dimension Filter Popover */}
        {isPopoverOpen && (
          <div
            ref={popoverRef}
            className="absolute left-0 top-full z-40 mt-1.5 w-[280px] rounded-lg border border-[#374151] bg-[#111827] p-2.5 shadow-2xl space-y-2"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex rounded border border-[#1F2937] bg-[#0B0F19] p-0.5 text-[10px] font-semibold">
                <button
                  type="button"
                  onClick={() =>
                    updateDimFilter(
                      def.id,
                      activeCount > 0 ? { mode: 'include', values: rule!.values } : null
                    )
                  }
                  className={`rounded px-2 py-0.5 ${
                    (rule?.mode ?? 'include') === 'include'
                      ? 'bg-[#06B6D4]/20 text-[#22D3EE]'
                      : 'text-[#9CA3AF] hover:text-[#F9FAFB]'
                  }`}
                >
                  Include
                </button>
                <button
                  type="button"
                  onClick={() =>
                    updateDimFilter(def.id, { mode: 'exclude', values: rule?.values ?? [] })
                  }
                  className={`rounded px-2 py-0.5 ${
                    rule?.mode === 'exclude'
                      ? 'bg-[#F59E0B]/20 text-[#FBBF24]'
                      : 'text-[#9CA3AF] hover:text-[#F9FAFB]'
                  }`}
                >
                  Exclude
                </button>
              </div>
              <div className="flex items-center gap-1.5 text-[10px]">
                <button
                  type="button"
                  onClick={() => updateDimFilter(def.id, null)}
                  className="text-[#22D3EE] hover:underline"
                >
                  All
                </button>
                <span className="text-[#374151]">·</span>
                <button
                  type="button"
                  onClick={() => setOpenFilterKey(null)}
                  className="text-[#9CA3AF] hover:text-[#F9FAFB]"
                >
                  Done
                </button>
              </div>
            </div>

            {options.length > 6 && (
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[#6B7280]" />
                <input
                  type="text"
                  value={filterSearch}
                  onChange={(e) => setFilterSearch(e.target.value)}
                  placeholder={`Search ${def.label}...`}
                  className="w-full rounded border border-[#1F2937] bg-[#0B0F19] py-1 pl-6 pr-2 text-[11px] text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>
            )}

            <div className="max-h-52 space-y-0.5 overflow-y-auto pr-0.5">
              {filteredOptions.length === 0 ? (
                <div className="py-3 text-center text-[11px] text-[#6B7280]">No values found.</div>
              ) : (
                filteredOptions.map((val) => {
                  const checked = Boolean(rule?.values.includes(val));
                  return (
                    <label
                      key={val}
                      className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-[11px] text-[#D1D5DB] hover:bg-[#1F2937]/60"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          const curMode = rule?.mode ?? 'include';
                          const curVals = rule?.values ?? [];
                          const nextVals = checked
                            ? curVals.filter((v) => v !== val)
                            : [...curVals, val];
                          updateDimFilter(
                            def.id,
                            nextVals.length > 0 ? { mode: curMode, values: nextVals } : null
                          );
                        }}
                        className="h-3.5 w-3.5 rounded border-[#374151] bg-[#0B0F19] text-[#06B6D4]"
                      />
                      <span className="metric-num truncate" title={val}>
                        {val}
                      </span>
                    </label>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderMultiShelf = (
    shelf: 'columns' | 'rows',
    pills: ShelfPill[],
    placeholder: string
  ) => {
    const isOver = dragOverShelf === shelf;
    return (
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragOverShelf(shelf);
        }}
        onDragLeave={() => setDragOverShelf(null)}
        onDrop={(e) => handleDrop(shelf, e)}
        className={`relative flex min-h-[36px] flex-1 flex-wrap items-center gap-1.5 rounded-md border px-2.5 py-1 transition-colors ${
          isOver
            ? 'border-[#06B6D4] bg-[#06B6D4]/15 border-dashed'
            : 'border-[#1F2937] bg-[#0B0F19]'
        }`}
      >
        {pills.length > 0 ? (
          <>
            {pills.map((p, idx) => (
              <React.Fragment key={`${p.id}-${p.agg || ''}-${idx}`}>
                {idx > 0 && <ChevronRight className="h-3 w-3 shrink-0 text-[#4B5563]" />}
                {renderPillElement(p, shelf, idx, pills.length)}
              </React.Fragment>
            ))}
            <span className="ml-1 text-[10.5px] italic text-[#4B5563]">
              + Drop dimension or measure...
            </span>
          </>
        ) : (
          <span className="text-[11px] italic text-[#6B7280]">{placeholder}</span>
        )}
      </div>
    );
  };

  // =========================================================================
  // 1. PURE SVG TABLEAU HORIZONTAL BAR TABLE (Merged Groups + Separate X-Axes)
  // =========================================================================
  const renderHorizontalGrid = () => {
    if (!result || result.layout !== 'horizontal-grid') return null;
    const headers = result.rowDimHeaders || [];
    const tracks = result.tracks || [];
    const gridRows = result.gridRows || [];
    if (gridRows.length === 0 || tracks.length === 0) {
      return (
        <div className="flex h-[260px] items-center justify-center text-xs text-[#9CA3AF]">
          No matching data for the current selection and filters.
        </div>
      );
    }

    const isStacked = result.mode === 'stacked-bar';
    const numDimCols = headers.length;
    const totalW = Math.max(680, chartWidth);

    // Smart auto-sized width per dimension column (leaves generous room for bar tracks)
    const maxLabelBudget = Math.floor(totalW * (tracks.length > 1 ? 0.44 : 0.48));
    const rawColWidths = headers.map((hdr, ci) => {
      const maxChars = gridRows.reduce(
        (m, r) => Math.max(m, String(r.cols[ci] || '').length),
        hdr.length
      );
      const isLast = ci === numDimCols - 1;
      const minW = numDimCols === 1 ? 150 : isLast ? 170 : 125;
      const maxW = numDimCols === 1 ? 340 : isLast ? 280 : 195;
      return Math.min(maxW, Math.max(minW, Math.ceil(maxChars * 6.4) + 20));
    });
    const rawLabelSum = rawColWidths.reduce((a, b) => a + b, 0);
    const scaleDown = rawLabelSum > maxLabelBudget ? maxLabelBudget / rawLabelSum : 1;
    const colWidths = rawColWidths.map((w) => Math.max(95, Math.floor(w * scaleDown)));
    const labelBlockW = colWidths.reduce((a, b) => a + b, 0);

    const trackGap = tracks.length > 1 ? 14 : 0;
    const rightPad = 14;
    const barPlotTotalW = Math.max(260, totalW - labelBlockW - rightPad - trackGap * (tracks.length - 1));
    const singleTrackW = Math.floor(barPlotTotalW / tracks.length);
    const valuePadRight = 64; // inline end-of-bar value label space
    const innerBarW = Math.max(100, singleTrackW - valuePadRight);

    // Compute per-track ceiling (respecting Shared vs Independent for facet tracks)
    const visibleTrackMaxes = tracks.map((tr) => {
      let mv = 0;
      for (const row of gridRows) {
        const vals = row.trackValues[tr.key] || {};
        if (isStacked) {
          const sum = visibleSeries.reduce((acc, s) => acc + Number(vals[s.key] || 0), 0);
          if (sum > mv) mv = sum;
        } else {
          for (const s of visibleSeries) {
            const v = Number(vals[s.key] || 0);
            if (v > mv) mv = v;
          }
        }
      }
      return mv;
    });
    const globalFacetMax = Math.max(...visibleTrackMaxes, 1);
    const trackCeilings = tracks.map((_, idx) =>
      computeNiceCeiling(result.isFacetTracks && axisScale === 'shared' ? globalFacetMax : visibleTrackMaxes[idx])
    );

    // Row geometry
    const headerH = 30;
    const axisH = 42;
    const seriesCount = Math.max(1, visibleSeries.length);
    const barThickness = isStacked ? 16 : seriesCount <= 2 ? 12 : seriesCount <= 4 ? 9 : 7;
    const barGap = isStacked ? 0 : 2;
    const barsBlockH = isStacked ? barThickness : seriesCount * barThickness + (seriesCount - 1) * barGap;
    const rowH = Math.max(34, barsBlockH + 14);
    const bodyH = gridRows.length * rowH;
    const svgH = headerH + bodyH + axisH;

    // Precompute column X offsets
    const colX: number[] = [];
    let cx = 0;
    for (const w of colWidths) {
      colX.push(cx);
      cx += w;
    }

    // Precompute merged group spans for outer dimension columns (0 .. numDimCols - 2)
    const groupSpans: { colIdx: number; startRow: number; rowCount: number; label: string }[] = [];
    for (let ci = 0; ci < numDimCols - 1; ci++) {
      let r = 0;
      while (r < gridRows.length) {
        let end = r + 1;
        while (end < gridRows.length) {
          let same = true;
          for (let k = 0; k <= ci; k++) {
            if (gridRows[end].cols[k] !== gridRows[r].cols[k]) {
              same = false;
              break;
            }
          }
          if (!same) break;
          end++;
        }
        groupSpans.push({
          colIdx: ci,
          startRow: r,
          rowCount: end - r,
          label: gridRows[r].cols[ci] || '',
        });
        r = end;
      }
    }

    const dividerStroke = isLight ? '#CBD5E1' : '#334155';
    const subtleRowStroke = isLight ? '#F1F5F9' : '#1E293B';
    const hoverFill = isLight ? 'rgba(6,182,212,0.07)' : 'rgba(6,182,212,0.09)';

    return (
      <div className="relative w-full overflow-x-auto">
        <svg
          className="recharts-surface block select-none"
          width={totalW}
          height={svgH}
          viewBox={`0 0 ${totalW} ${svgH}`}
          onMouseLeave={() => setHoveredGridRow(null)}
        >
          {/* Header Row */}
          <rect x={0} y={0} width={totalW} height={headerH} fill={isLight ? '#F8FAFC' : '#0F172A'} />
          {headers.map((h, ci) => (
            <text
              key={`hdr-${ci}`}
              x={colX[ci] + 8}
              y={19}
              fill={mutedTextFill}
              fontSize={10.5}
              fontWeight={700}
              fontFamily="Inter, system-ui, sans-serif"
            >
              {h}
            </text>
          ))}
          {tracks.map((tr, ti) => {
            const tx = labelBlockW + ti * (singleTrackW + trackGap);
            return (
              <text
                key={`thdr-${tr.key}`}
                x={tx + 6}
                y={19}
                fill={primaryTextFill}
                fontSize={10.5}
                fontWeight={700}
                fontFamily="Inter, system-ui, sans-serif"
              >
                {tr.label}
              </text>
            );
          })}
          <line x1={0} y1={headerH} x2={totalW} y2={headerH} stroke={dividerStroke} strokeWidth={1} />

          {/* Vertical Gridlines per Track */}
          {tracks.map((tr, ti) => {
            const tx = labelBlockW + ti * (singleTrackW + trackGap);
            const ticks = [0, 0.25, 0.5, 0.75, 1];
            return (
              <g key={`grid-${tr.key}`}>
                {ti > 0 && (
                  <line
                    x1={tx - trackGap / 2}
                    y1={0}
                    x2={tx - trackGap / 2}
                    y2={headerH + bodyH + axisH}
                    stroke={gridStroke}
                    strokeWidth={1}
                  />
                )}
                {ticks.map((frac, k) => {
                  const gx = tx + frac * innerBarW;
                  return (
                    <line
                      key={k}
                      x1={gx}
                      y1={headerH}
                      x2={gx}
                      y2={headerH + bodyH}
                      stroke={k === 0 ? dividerStroke : gridStroke}
                      strokeDasharray={k === 0 ? undefined : '3 3'}
                      strokeWidth={1}
                    />
                  );
                })}
              </g>
            );
          })}

          {/* Body Rows (Leaf Column + Horizontal Bars + Inline Value Labels) */}
          {gridRows.map((row, ri) => {
            const yTop = headerH + ri * rowH;
            const isHovered = hoveredGridRow?.row.rowKey === row.rowKey;
            const leafColIdx = numDimCols - 1;
            const leafWidth = colWidths[leafColIdx];
            const leafMaxChars = Math.max(12, Math.floor((leafWidth - 14) / 6.3));
            const leafLines = wrapLabelLines(row.cols[leafColIdx] || '', leafMaxChars, 2);
            const barStartY = yTop + (rowH - barsBlockH) / 2;

            return (
              <g
                key={row.rowKey}
                onMouseMove={(e) => {
                  const rect = chartAreaRef.current?.getBoundingClientRect();
                  setHoveredGridRow({
                    row,
                    x: rect ? e.clientX - rect.left + 14 : 20,
                    y: rect ? e.clientY - rect.top - 10 : 20,
                  });
                }}
                style={{ cursor: 'default' }}
              >
                {/* Hover highlight across leaf + bars */}
                <rect
                  x={colX[leafColIdx]}
                  y={yTop}
                  width={totalW - colX[leafColIdx]}
                  height={rowH}
                  fill={isHovered ? hoverFill : 'transparent'}
                />
                {/* Subtle row divider */}
                {ri > 0 && (
                  <line
                    x1={colX[leafColIdx]}
                    y1={yTop}
                    x2={totalW}
                    y2={yTop}
                    stroke={subtleRowStroke}
                    strokeWidth={0.75}
                  />
                )}

                {/* Leaf dimension label (2-line wrapped, never clipped to 1 word) */}
                <g>
                  <title>{row.cols.join(' › ')}</title>
                  {leafLines.map((ln, li) => (
                    <text
                      key={li}
                      x={colX[leafColIdx] + 8}
                      y={
                        leafLines.length === 1
                          ? yTop + rowH / 2 + 3.5
                          : yTop + rowH / 2 - 2 + li * 12
                      }
                      fill={primaryTextFill}
                      fontSize={10.5}
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {ln}
                    </text>
                  ))}
                </g>

                {/* Bars per Track */}
                {tracks.map((tr, ti) => {
                  const tx = labelBlockW + ti * (singleTrackW + trackGap);
                  const ceil = trackCeilings[ti] || 1;
                  const vals = row.trackValues[tr.key] || {};

                  if (isStacked) {
                    let curX = tx;
                    let totalVal = 0;
                    return (
                      <g key={`${row.rowKey}-${tr.key}`}>
                        {visibleSeries.map((s) => {
                          const v = Number(vals[s.key] || 0);
                          totalVal += v;
                          const w = Math.max(0, (v / ceil) * innerBarW);
                          const segX = curX;
                          curX += w;
                          return w > 0.3 ? (
                            <rect
                              key={s.key}
                              x={segX}
                              y={barStartY}
                              width={w}
                              height={barThickness}
                              fill={s.color}
                              rx={1}
                            />
                          ) : null;
                        })}
                        {totalVal > 0 && (
                          <text
                            x={curX + 5}
                            y={barStartY + barThickness / 2 + 3.5}
                            fill={mutedTextFill}
                            fontSize={9.5}
                            fontFamily="JetBrains Mono, monospace"
                          >
                            {fmtBarVal(totalVal, tr.unit)}
                          </text>
                        )}
                      </g>
                    );
                  }

                  // Grouped horizontal bars
                  return (
                    <g key={`${row.rowKey}-${tr.key}`}>
                      {visibleSeries.map((s, si) => {
                        const v = Number(vals[s.key] || 0);
                        const w = v > 0 ? Math.max(2, (v / ceil) * innerBarW) : 0;
                        const by = barStartY + si * (barThickness + barGap);
                        return (
                          <g key={s.key}>
                            {w > 0 && (
                              <rect
                                x={tx}
                                y={by}
                                width={w}
                                height={barThickness}
                                fill={s.color}
                                rx={2}
                              />
                            )}
                            {v > 0 && seriesCount <= 3 && (
                              <text
                                x={tx + w + 5}
                                y={by + barThickness / 2 + 3}
                                fill={mutedTextFill}
                                fontSize={seriesCount <= 2 ? 9.5 : 8.5}
                                fontFamily="JetBrains Mono, monospace"
                              >
                                {fmtBarVal(v, tr.unit)}
                              </text>
                            )}
                          </g>
                        );
                      })}
                    </g>
                  );
                })}
              </g>
            );
          })}

          {/* Merged Outer Dimension Group Labels + Crisp Group Dividers */}
          {groupSpans.map((sp, idx) => {
            const yTop = headerH + sp.startRow * rowH;
            const colW = colWidths[sp.colIdx];
            const maxChars = Math.max(10, Math.floor((colW - 14) / 6.4));
            const maxLines = sp.rowCount >= 2 ? 3 : 2;
            const lines = wrapLabelLines(sp.label, maxChars, maxLines);

            return (
              <g key={`span-${sp.colIdx}-${sp.startRow}-${idx}`}>
                <title>{sp.label}</title>
                {sp.startRow > 0 && (
                  <line
                    x1={colX[sp.colIdx]}
                    y1={yTop}
                    x2={totalW}
                    y2={yTop}
                    stroke={sp.colIdx === 0 ? dividerStroke : gridStroke}
                    strokeWidth={sp.colIdx === 0 ? 1.15 : 0.85}
                  />
                )}
                {lines.map((ln, li) => (
                  <text
                    key={li}
                    x={colX[sp.colIdx] + 8}
                    y={yTop + 16 + li * 12}
                    fill={sp.colIdx === 0 ? primaryTextFill : mutedTextFill}
                    fontSize={10.5}
                    fontWeight={sp.colIdx === 0 ? 700 : 600}
                    fontFamily="Inter, system-ui, sans-serif"
                  >
                    {ln}
                  </text>
                ))}
              </g>
            );
          })}

          {/* Bottom Numeric Axis per Track */}
          <line
            x1={0}
            y1={headerH + bodyH}
            x2={totalW}
            y2={headerH + bodyH}
            stroke={dividerStroke}
            strokeWidth={1}
          />
          {tracks.map((tr, ti) => {
            const tx = labelBlockW + ti * (singleTrackW + trackGap);
            const ceil = trackCeilings[ti] || 1;
            const ticks = [0, 0.25, 0.5, 0.75, 1];
            return (
              <g key={`axis-${tr.key}`}>
                {ticks.map((frac, k) => {
                  const gx = tx + frac * innerBarW;
                  return (
                    <text
                      key={k}
                      x={gx}
                      y={headerH + bodyH + 15}
                      textAnchor={k === 0 ? 'start' : k === ticks.length - 1 ? 'end' : 'middle'}
                      fill={tickFill}
                      fontSize={9.5}
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {fmtAxisNum(ceil * frac)}
                    </text>
                  );
                })}
                <text
                  x={tx + innerBarW / 2}
                  y={headerH + bodyH + 32}
                  textAnchor="middle"
                  fill={mutedTextFill}
                  fontSize={10}
                  fontWeight={600}
                  fontFamily="Inter, system-ui, sans-serif"
                >
                  {tr.subtitle || tr.label}
                </text>
              </g>
            );
          })}
        </svg>

        {/* Floating Rich Hover Tooltip */}
        {hoveredGridRow && (
          <div
            className="pointer-events-none absolute z-30 max-w-[360px] rounded-md border px-2.5 py-2 text-xs shadow-xl"
            style={{
              left: Math.min(hoveredGridRow.x, Math.max(16, totalW - 280)),
              top: Math.max(8, hoveredGridRow.y),
              backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
              borderColor: isLight ? '#CBD5E1' : '#374151',
              color: isLight ? '#0F172A' : '#F9FAFB',
            }}
          >
            <div className="space-y-0.5 border-b border-[#1F2937]/60 pb-1.5 mb-1.5">
              {hoveredGridRow.row.cols.map((c, idx) => (
                <div key={idx} className="text-[11px]">
                  <span className="text-[#9CA3AF]">{headers[idx]}: </span>
                  <span className="metric-num font-semibold text-[#22D3EE]">{c}</span>
                </div>
              ))}
            </div>
            <div className="space-y-1">
              {tracks.map((tr) => {
                const vals = hoveredGridRow.row.trackValues[tr.key] || {};
                return (
                  <div key={tr.key} className="text-[11px]">
                    {tracks.length > 1 && (
                      <div className="text-[10px] font-bold uppercase text-[#9CA3AF]">{tr.label}</div>
                    )}
                    {visibleSeries.map((s) => (
                      <div key={s.key} className="flex items-center justify-between gap-4">
                        <span className="inline-flex items-center gap-1.5">
                          <span className="h-2 w-2 rounded-sm" style={{ backgroundColor: s.color }} />
                          <span>{s.label}</span>
                        </span>
                        <span className="metric-num font-semibold">
                          {fmtBarVal(Number(vals[s.key] || 0), tr.unit)}
                        </span>
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  // =========================================================================
  // 2. VERTICAL MULTI-BAND / MULTI-PANE CHARTS (Separate Y-Axes + Col Panes)
  // =========================================================================
  const renderVerticalCharts = () => {
    if (!result || result.layout !== 'vertical-charts') return null;
    const bands = result.rowBands || [];
    if (bands.length === 0) return null;

    // Global ceiling when facet bands share Y scale
    const globalBandMax = Math.max(...bands.map((b) => b.maxVal || 0), 1);

    return (
      <div className="space-y-3">
        {bands.map((band) => {
          const bandCeil =
            result.isFacetBands && axisScale === 'shared'
              ? Math.max(1, Math.ceil(globalBandMax * 1.12))
              : Math.max(1, Math.ceil((band.maxVal || 1) * 1.12));
          const multiPanel = band.panels.length > 1;

          return (
            <div
              key={band.bandKey}
              data-band-title={band.bandLabel}
              className={
                bands.length > 1
                  ? 'rounded-md border border-[#1F2937]/80 bg-[#0B0F19]/25 p-2'
                  : ''
              }
            >
              <div className="mb-1 flex items-center justify-between px-1 text-[11px] font-bold text-[#22D3EE]">
                <span>{band.bandLabel}</span>
              </div>
              <div
                className={
                  multiPanel
                    ? 'flex flex-nowrap overflow-x-auto divide-x divide-[#1F2937] rounded border border-[#1F2937]/70 bg-[#0B0F19]/20'
                    : 'w-full'
                }
              >
                {band.panels.map((panel, pIdx) => {
                  const showY = pIdx === 0 || axisScale === 'independent';
                  const maxLabelChars = panel.rows.reduce(
                    (m, r) => Math.max(m, Math.min(30, String(r.x || '').length)),
                    5
                  );
                  const verticalLabels = panel.rows.length > 6 || maxLabelChars > 12;
                  const xAxisHeight = verticalLabels
                    ? Math.min(175, Math.max(48, Math.ceil(maxLabelChars * 5.8) + 14))
                    : 34;
                  const panelChartHeight = (bands.length > 1 ? 190 : 275) + xAxisHeight;
                  const commonX = (
                    <XAxis
                      dataKey="x"
                      interval={panel.rows.length > 24 ? Math.floor(panel.rows.length / 12) : 0}
                      height={xAxisHeight}
                      axisLine={{ stroke: gridStroke }}
                      tickLine={false}
                      tick={
                        verticalLabels
                          ? (props: { x?: number; y?: number; payload?: { value?: string | number } }) => {
                              const x = Number(props.x ?? 0);
                              const y = Number(props.y ?? 0);
                              const full = String(props.payload?.value ?? '');
                              const display = full.length > 30 ? `${full.slice(0, 28)}…` : full;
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
                            }
                          : { fill: tickFill, fontSize: 9.5, fontFamily: 'JetBrains Mono, monospace' }
                      }
                    />
                  );
                  const commonY = (
                    <YAxis
                      domain={
                        axisScale === 'shared' && (multiPanel || result.isFacetBands)
                          ? [0, bandCeil]
                          : [0, 'auto']
                      }
                      hide={!showY}
                      width={showY ? 56 : 0}
                      tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                      axisLine={showY ? { stroke: gridStroke } : false}
                      tickLine={false}
                      tickFormatter={fmtAxisNum}
                    />
                  );
                  const commonTooltip = (
                    <Tooltip
                      cursor={{ fill: isLight ? 'rgba(15,23,42,0.05)' : 'rgba(255,255,255,0.05)' }}
                      contentStyle={{
                        backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                        borderColor: isLight ? '#CBD5E1' : '#374151',
                        borderRadius: 8,
                        fontSize: 11,
                      }}
                      formatter={(val: number, name: string) => [fmtBarVal(Number(val), band.unit), name]}
                    />
                  );
                  const nonEmptyPanelSeries = visibleSeries.filter((s) =>
                    panel.rows.some((r) => Number(r[s.key] || 0) !== 0)
                  );
                  const panelSeries =
                    nonEmptyPanelSeries.length > 0 ? nonEmptyPanelSeries : visibleSeries;

                  return (
                    <div
                      key={`${band.bandKey}-${panel.panelKey}`}
                      data-panel-title={multiPanel ? panel.panelKey : undefined}
                      className={
                        multiPanel
                          ? showY
                            ? 'min-w-[300px] flex-[1.15] p-2'
                            : 'min-w-[240px] flex-1 p-2'
                          : 'w-full'
                      }
                    >
                      {multiPanel && (
                        <div className={`mb-1 text-xs font-bold text-[#F9FAFB] ${showY ? 'pl-14' : 'pl-2'}`}>
                          {panel.panelKey}
                        </div>
                      )}
                      <div style={{ height: panelChartHeight }} className="w-full">
                        <ResponsiveContainer width="100%" height="100%">
                          {result.mode === 'line' ? (
                            <LineChart
                              data={panel.rows}
                              margin={{ top: 10, right: 16, left: showY ? 4 : 2, bottom: 8 }}
                            >
                              <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                              {commonX}
                              {commonY}
                              {commonTooltip}
                              {panelSeries.map((s) => (
                                <Line
                                  key={s.key}
                                  type="monotone"
                                  dataKey={s.key}
                                  name={s.label}
                                  stroke={s.color}
                                  strokeWidth={2}
                                  dot={panel.rows.length <= 20}
                                  isAnimationActive={false}
                                />
                              ))}
                            </LineChart>
                          ) : result.mode === 'area' ? (
                            <AreaChart
                              data={panel.rows}
                              margin={{ top: 10, right: 16, left: showY ? 4 : 2, bottom: 8 }}
                            >
                              <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                              {commonX}
                              {commonY}
                              {commonTooltip}
                              {panelSeries.map((s) => (
                                <Area
                                  key={s.key}
                                  type="monotone"
                                  dataKey={s.key}
                                  name={s.label}
                                  stroke={s.color}
                                  fill={s.color}
                                  fillOpacity={0.18}
                                  strokeWidth={2}
                                  isAnimationActive={false}
                                />
                              ))}
                            </AreaChart>
                          ) : (
                            <BarChart
                              data={panel.rows}
                              margin={{ top: 10, right: 16, left: showY ? 4 : 2, bottom: 8 }}
                            >
                              <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                              {commonX}
                              {commonY}
                              {commonTooltip}
                              {panelSeries.map((s) => (
                                <Bar
                                  key={s.key}
                                  stackId={result.mode === 'stacked-bar' ? 'a' : undefined}
                                  dataKey={s.key}
                                  name={s.label}
                                  fill={s.color}
                                  radius={result.mode === 'stacked-bar' ? [0, 0, 0, 0] : [3, 3, 0, 0]}
                                  isAnimationActive={false}
                                />
                              ))}
                            </BarChart>
                          )}
                        </ResponsiveContainer>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  // =========================================================================
  // 3. SCATTER CHARTS (Measure vs Measure)
  // =========================================================================
  const renderScatterCharts = () => {
    if (!result || result.layout !== 'scatter') return null;
    const panels = result.panels || [];
    if (panels.length === 0) return null;
    const multiPanel = panels.length > 1;
    const xLabel = result.xLabel || 'X';
    const yLabel = result.yLabel || 'Y';

    let maxY = 0;
    for (const p of panels) {
      for (const pt of p.points) {
        if (!hiddenSeries.has(pt.seriesKey) && pt.y > maxY) maxY = pt.y;
      }
    }
    const ceilY = Math.max(1, Math.ceil(maxY * 1.12));

    return (
      <div
        className={
          multiPanel
            ? 'flex flex-nowrap overflow-x-auto divide-x divide-[#1F2937] rounded-md border border-[#1F2937]/80 bg-[#0B0F19]/30'
            : 'w-full'
        }
      >
        {panels.map((panel, idx) => {
          const showY = idx === 0;
          return (
            <div
              key={panel.panelKey}
              data-panel-title={multiPanel ? panel.panelKey : undefined}
              className={multiPanel ? (showY ? 'min-w-[320px] flex-[1.15] p-2' : 'min-w-[260px] flex-1 p-2') : 'w-full'}
            >
              {multiPanel && (
                <div className="mb-1 text-center text-xs font-semibold text-[#F9FAFB]">
                  {panel.panelKey}
                </div>
              )}
              <div className="h-[340px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <ScatterChart margin={{ top: 14, right: 16, left: showY ? 8 : 2, bottom: 24 }}>
                    <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" />
                    <XAxis
                      type="number"
                      dataKey="x"
                      name={xLabel}
                      tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                      tickFormatter={fmtAxisNum}
                      label={{ value: xLabel, position: 'insideBottom', offset: -12, fill: tickFill, fontSize: 10 }}
                    />
                    <YAxis
                      type="number"
                      dataKey="y"
                      name={yLabel}
                      domain={[0, ceilY]}
                      hide={!showY}
                      width={56}
                      tick={{ fill: tickFill, fontSize: 10, fontFamily: 'JetBrains Mono, monospace' }}
                      tickFormatter={fmtAxisNum}
                    />
                    <ZAxis type="number" dataKey="samples" range={[36, 180]} name="Samples" />
                    <Tooltip
                      cursor={{ strokeDasharray: '3 3' }}
                      content={({ active, payload }) => {
                        if (!active || !payload || payload.length === 0) return null;
                        const pt = payload[0].payload as StudioScatterPoint;
                        return (
                          <div
                            className="rounded-md border px-2.5 py-2 text-xs shadow-lg"
                            style={{
                              backgroundColor: isLight ? '#FFFFFF' : '#0B0F19',
                              borderColor: isLight ? '#CBD5E1' : '#374151',
                              color: isLight ? '#0F172A' : '#F9FAFB',
                            }}
                          >
                            <div className="metric-num font-semibold text-[#06B6D4]">{pt.label}</div>
                            <div className="mt-1 space-y-0.5 text-[11px]">
                              <div>Series: <strong>{pt.seriesLabel}</strong></div>
                              <div>{xLabel}: <strong className="metric-num">{pt.x.toLocaleString()}</strong></div>
                              <div>{yLabel}: <strong className="metric-num">{pt.y.toLocaleString()}</strong></div>
                              <div>Samples: <strong className="metric-num">{pt.samples.toLocaleString()}</strong></div>
                            </div>
                          </div>
                        );
                      }}
                    />
                    {visibleSeries.map((s) => (
                      <Scatter
                        key={s.key}
                        name={s.label}
                        data={panel.points.filter((p) => p.seriesKey === s.key)}
                        fill={s.color}
                        fillOpacity={0.82}
                        isAnimationActive={false}
                      />
                    ))}
                  </ScatterChart>
                </ResponsiveContainer>
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div className="space-y-3">
      {/* Studio Header + Marks + Test IDs + Recipes */}
      <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <FlaskConical className="h-4 w-4 text-[#A855F7]" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
              Chart Studio — Tableau-Style DuckDB Playground
            </h2>
            <span className="rounded border border-[#A855F7]/40 bg-[#A855F7]/15 px-1.5 py-0.5 text-[9.5px] font-bold uppercase text-[#C084FC]">
              Lab · Admin Only
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Starter Recipes:
            </span>
            <button
              type="button"
              onClick={() => applyRecipe('scen-tx-horiz')}
              className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
            >
              Scenario › Tx Table
            </button>
            <button
              type="button"
              onClick={() => applyRecipe('dual-axis')}
              className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
            >
              Dual-Axis P95 + Count
            </button>
            <button
              type="button"
              onClick={() => applyRecipe('scen-p95')}
              className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
            >
              Scenario P95
            </button>
            <button
              type="button"
              onClick={() => applyRecipe('rt-hist')}
              className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
            >
              RT Histogram
            </button>
            <button
              type="button"
              onClick={() => applyRecipe('scatter-bytes')}
              className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
            >
              Bytes vs RT
            </button>
          </div>
        </div>

        {/* Marks + Axis Scale + Test IDs + Query Options */}
        <div className="flex flex-wrap items-center gap-3 border-t border-[#1F2937]/80 pt-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-1 text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Marks:
            </span>
            {(
              [
                { id: 'grouped-bar', label: 'Grouped Bar', icon: <BarChart3 className="h-3 w-3" /> },
                { id: 'stacked-bar', label: 'Stacked Bar', icon: <Layers className="h-3 w-3" /> },
                { id: 'line', label: 'Line', icon: <LineChartIcon className="h-3 w-3" /> },
                { id: 'area', label: 'Area', icon: <TrendingUp className="h-3 w-3" /> },
                { id: 'scatter', label: 'Scatter', icon: <ScatterChartIcon className="h-3 w-3" /> },
              ] as const
            ).map((ct) => (
              <button
                key={ct.id}
                type="button"
                onClick={() => setChartType(ct.id)}
                className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                  chartType === ct.id
                    ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                }`}
              >
                {ct.icon}
                <span>{ct.label}</span>
              </button>
            ))}
          </div>

          {showAxisScaleToggle && (
            <div className="flex items-center gap-1">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                Axes:
              </span>
              {(
                [
                  { id: 'shared', label: 'Shared' },
                  { id: 'independent', label: 'Independent' },
                ] as const
              ).map((o) => (
                <button
                  key={o.id}
                  type="button"
                  onClick={() => setAxisScale(o.id)}
                  className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                    axisScale === o.id
                      ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                      : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                  }`}
                >
                  {o.label}
                </button>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Test IDs:
            </span>
            {vaultRuns.slice(0, 8).map((r) => {
              const active = selectedRunIds.includes(r.id);
              return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => toggleRunId(r.id)}
                  className={`metric-num rounded border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
                    active
                      ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                      : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151]'
                  }`}
                  title={r.name}
                >
                  {shortRunCode(r)}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2 ml-auto">
            {hasRtBin && (
              <label className="inline-flex items-center gap-1 text-[11px] text-[#9CA3AF]">
                <span>Bin:</span>
                <input
                  type="number"
                  min={10}
                  max={10000}
                  step={50}
                  value={binMs}
                  onChange={(e) => setBinMs(Math.max(10, Number(e.target.value) || 250))}
                  className="metric-num w-[62px] rounded border border-[#1F2937] bg-[#0B0F19] px-1.5 py-0.5 text-[11px] text-[#F9FAFB]"
                />
                <span>ms</span>
              </label>
            )}
            <label className="inline-flex items-center gap-1 text-[11px] text-[#9CA3AF]">
              <span>Top:</span>
              <select
                value={topN}
                onChange={(e) => setTopN(Number(e.target.value))}
                className="rounded border border-[#1F2937] bg-[#0B0F19] px-1.5 py-0.5 text-[11px] text-[#F9FAFB]"
              >
                <option value={10}>10</option>
                <option value={15}>15</option>
                <option value={25}>25</option>
                <option value={50}>50</option>
                <option value={100}>100</option>
              </select>
            </label>
            <label className="inline-flex items-center gap-1 text-[11px] text-[#9CA3AF]">
              <span>Sort:</span>
              <select
                value={sortDir}
                onChange={(e) => setSortDir(e.target.value as 'desc' | 'asc' | 'label')}
                className="rounded border border-[#1F2937] bg-[#0B0F19] px-1.5 py-0.5 text-[11px] text-[#F9FAFB]"
              >
                <option value="desc">Value Desc</option>
                <option value="asc">Value Asc</option>
                <option value="label">A–Z</option>
              </select>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[#D1D5DB]">
              <input
                type="checkbox"
                checked={applyGlobalFilters}
                onChange={(e) => setApplyGlobalFilters(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-[#374151] bg-[#0B0F19] text-[#06B6D4]"
              />
              <span>Global label filters</span>
            </label>
          </div>
        </div>
      </div>

      {/* Main 2-Column Tableau Workspace */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        {/* LEFT DATA PANE (Dimensions & Measures) */}
        <aside className="rounded-lg border border-[#1F2937] bg-[#111827] p-3 space-y-3 lg:col-span-3">
          <div>
            <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#22D3EE]">
              Dimensions (Blue Pills)
            </div>
            <div className="space-y-1">
              {DIMENSIONS.map((d) => (
                <div
                  key={d.id}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData('text/plain', d.id);
                    e.dataTransfer.effectAllowed = 'copy';
                  }}
                  className="group flex items-center justify-between gap-1 rounded border border-[#06B6D4]/25 bg-[#06B6D4]/8 px-2 py-1 text-[11px] font-medium text-[#E0F2FE] cursor-grab active:cursor-grabbing hover:border-[#06B6D4]/60"
                >
                  <span className="flex items-center gap-1.5 min-w-0">
                    <GripVertical className="h-3 w-3 shrink-0 text-[#06B6D4]/70" />
                    <span className="truncate">{d.label}</span>
                  </span>
                  <span className="hidden group-hover:inline-flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => addPillToShelf('columns', d.id)}
                      className="rounded bg-[#0B0F19] px-1 text-[9.5px] text-[#22D3EE] hover:bg-[#06B6D4]/30"
                      title="Add to Columns"
                    >
                      Col
                    </button>
                    <button
                      type="button"
                      onClick={() => addPillToShelf('rows', d.id)}
                      className="rounded bg-[#0B0F19] px-1 text-[9.5px] text-[#34D399] hover:bg-[#10B981]/30"
                      title="Add to Rows"
                    >
                      Row
                    </button>
                    {FILTERABLE_DIM_IDS.has(d.id) && (
                      <button
                        type="button"
                        onClick={() => addPillToShelf('filters', d.id)}
                        className="rounded bg-[#0B0F19] px-1 text-[9.5px] text-[#F59E0B] hover:bg-[#F59E0B]/30"
                        title="Add to Filters"
                      >
                        F
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => addPillToShelf('color', d.id)}
                      className="rounded bg-[#0B0F19] px-1 text-[9.5px] text-[#A855F7] hover:bg-[#A855F7]/30"
                      title="Set as Color / Legend"
                    >
                      C
                    </button>
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="border-t border-[#1F2937] pt-3">
            <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#34D399]">
              Measures (Green Pills)
            </div>
            <div className="space-y-1">
              {MEASURES.map((m) => (
                <div
                  key={m.id}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData('text/plain', m.id);
                    e.dataTransfer.effectAllowed = 'copy';
                  }}
                  className="group flex items-center justify-between gap-1 rounded border border-[#10B981]/25 bg-[#10B981]/8 px-2 py-1 text-[11px] font-medium text-[#D1FAE5] cursor-grab active:cursor-grabbing hover:border-[#10B981]/60"
                >
                  <span className="flex items-center gap-1.5 min-w-0">
                    <GripVertical className="h-3 w-3 shrink-0 text-[#10B981]/70" />
                    <span className="truncate">{m.label}</span>
                  </span>
                  <span className="hidden group-hover:inline-flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => addPillToShelf('columns', m.id)}
                      className="rounded bg-[#0B0F19] px-1 text-[9.5px] text-[#22D3EE] hover:bg-[#06B6D4]/30"
                      title="Add to Columns"
                    >
                      Col
                    </button>
                    <button
                      type="button"
                      onClick={() => addPillToShelf('rows', m.id)}
                      className="rounded bg-[#0B0F19] px-1 text-[9.5px] text-[#34D399] hover:bg-[#10B981]/30"
                      title="Add to Rows"
                    >
                      Row
                    </button>
                  </span>
                </div>
              ))}
            </div>
          </div>
        </aside>

        {/* RIGHT SHELVES + LIVE CANVAS */}
        <div className="space-y-3 lg:col-span-9">
          {/* 3 Clean Tableau Shelves: Columns, Rows, Color */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-3 space-y-2">
            <div className="flex items-center gap-2">
              <span className="w-[70px] shrink-0 text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                Columns
              </span>
              {renderMultiShelf(
                'columns',
                columns,
                'Drop Measure(s) for Horizontal Table, or Dimension(s) for Vertical Chart...'
              )}
            </div>

            <div className="flex items-center gap-2">
              <span className="w-[70px] shrink-0 text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                Rows
              </span>
              {renderMultiShelf(
                'rows',
                rows,
                'Drop Dimension(s) for Horizontal Table, or Measure(s) for Vertical Chart...'
              )}
            </div>

            <div className="flex items-center gap-2">
              <span className="inline-flex w-[70px] shrink-0 items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                <Filter className="h-3 w-3 text-[#F59E0B]" />
                Filters
              </span>
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOverShelf('filters');
                }}
                onDragLeave={() => setDragOverShelf(null)}
                onDrop={(e) => handleDrop('filters', e)}
                className={`relative flex min-h-[34px] flex-1 flex-wrap items-center gap-1.5 rounded-md border px-2.5 py-1 transition-colors ${
                  dragOverShelf === 'filters'
                    ? 'border-[#F59E0B] bg-[#F59E0B]/15 border-dashed'
                    : 'border-[#1F2937] bg-[#0B0F19]'
                }`}
              >
                {filterFields.length > 0 ? (
                  <>
                    {filterFields.map((fid, idx) =>
                      renderPillElement({ id: fid, kind: 'dimension' }, 'filters', idx, filterFields.length)
                    )}
                    <span className="ml-1 text-[10.5px] italic text-[#4B5563]">
                      + Drop another dimension to filter...
                    </span>
                  </>
                ) : (
                  <span className="text-[11px] italic text-[#6B7280]">
                    Optional: Drop any Dimension (Application, Scenario, Pass/Fail, HTTP Status...) to filter without adding to axes...
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <div className="flex flex-1 min-w-[240px] items-center gap-2">
                <span className="w-[70px] shrink-0 text-[10.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  Color
                </span>
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOverShelf('color');
                  }}
                  onDragLeave={() => setDragOverShelf(null)}
                  onDrop={(e) => handleDrop('color', e)}
                  className={`relative flex min-h-[34px] flex-1 max-w-[340px] items-center gap-2 rounded-md border px-2.5 py-1 transition-colors ${
                    dragOverShelf === 'color'
                      ? 'border-[#06B6D4] bg-[#06B6D4]/15 border-dashed'
                      : 'border-[#1F2937] bg-[#0B0F19]'
                  }`}
                >
                  {colorField ? (
                    renderPillElement({ id: colorField, kind: 'dimension' }, 'color', 0, 1)
                  ) : (
                    <span className="text-[11px] italic text-[#6B7280]">
                      Optional: Drop Dimension to color/stack...
                    </span>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={swapColumnsAndRows}
                  className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1 text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
                  title="Swap Columns and Rows (flips Horizontal ↔ Vertical)"
                >
                  <ArrowLeftRight className="h-3 w-3" />
                  Swap Columns ↔ Rows
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setColumns([]);
                    setRows([]);
                    setFilterFields([]);
                    setColorField(null);
                    setDimFilters({});
                    setOpenFilterKey(null);
                    setError(null);
                  }}
                  className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[#9CA3AF] hover:text-[#F9FAFB]"
                >
                  <RotateCcw className="h-3 w-3" />
                  Clear
                </button>
                {result && (
                  <span className="metric-num text-[10.5px] text-[#9CA3AF]">
                    DuckDB: <strong className="text-[#22D3EE]">{result.elapsedMs} ms</strong> ·{' '}
                    {result.rawRows.length} rows
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Live Chart Canvas Card */}
          <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-4 py-2.5">
              <div className="flex items-center gap-2 min-w-0">
                <BarChart2 className="h-4 w-4 shrink-0 text-[#06B6D4]" />
                <span className="truncate text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]" title={chartTitle}>
                  {chartTitle}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {result && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setSaveError(null);
                        setSaveMessage(null);
                        if (!showSaveBar) setCustomChartTitle(chartTitle);
                        setShowSaveBar((v) => !v);
                      }}
                      className={`inline-flex items-center gap-1 rounded border px-2.5 py-1 text-[10.5px] font-semibold transition-colors ${
                        showSaveBar
                          ? 'border-[#10B981]/60 bg-[#10B981]/20 text-[#34D399]'
                          : 'border-[#10B981]/45 bg-[#10B981]/12 text-[#34D399] hover:bg-[#10B981]/25'
                      }`}
                    >
                      <PlusCircle className="h-3 w-3" />
                      Add to Custom Charts
                    </button>
                    <button
                      type="button"
                      onClick={handleCopyPng}
                      className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
                    >
                      {copyState === 'idle' ? (
                        <>
                          <Camera className="h-3 w-3" />
                          PNG
                        </>
                      ) : (
                        <>
                          <Check className="h-3 w-3 text-[#10B981]" />
                          {copyState === 'copied' ? 'Copied' : 'Saved'}
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={handleExportCsv}
                      className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
                    >
                      <Download className="h-3 w-3" />
                      CSV
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowDataDrawer((v) => !v)}
                      className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[10.5px] font-medium ${
                        showDataDrawer
                          ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                          : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:text-[#F9FAFB]'
                      }`}
                    >
                      <Code2 className="h-3 w-3" />
                      Data &amp; SQL
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Inline Custom Title Save Bar */}
            {showSaveBar && result && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleSaveToCustomCharts();
                }}
                className="flex flex-wrap items-center gap-2 border-b border-[#1F2937] bg-[#0B0F19]/60 px-4 py-2.5 text-xs"
              >
                <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#34D399]">
                  Custom Title:
                </span>
                <input
                  type="text"
                  value={customChartTitle}
                  onChange={(e) => setCustomChartTitle(e.target.value)}
                  placeholder="Enter a custom chart title for Custom Charts & HTML Export..."
                  autoFocus
                  className="min-w-[260px] flex-1 rounded border border-[#374151] bg-[#111827] px-2.5 py-1 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#10B981] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={savingChart}
                  className="inline-flex items-center gap-1 rounded border border-[#10B981]/50 bg-[#10B981]/20 px-3 py-1 text-[11px] font-semibold text-[#34D399] hover:bg-[#10B981]/30 disabled:opacity-50"
                >
                  {savingChart ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
                  Save to Custom Charts
                </button>
                <button
                  type="button"
                  onClick={() => setShowSaveBar(false)}
                  className="rounded border border-[#1F2937] bg-[#111827] px-2.5 py-1 text-[11px] text-[#9CA3AF] hover:text-[#F9FAFB]"
                >
                  Cancel
                </button>
                {saveError && (
                  <span className="w-full text-[11px] text-[#FCA5A5]">{saveError}</span>
                )}
              </form>
            )}

            {saveMessage && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#10B981]/30 bg-[#10B981]/10 px-4 py-2 text-[11px] text-[#34D399]">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <Check className="h-3.5 w-3.5" />
                  {saveMessage}
                </span>
                {onOpenCustomCharts && (
                  <button
                    type="button"
                    onClick={onOpenCustomCharts}
                    className="rounded border border-[#10B981]/40 bg-[#0B0F19]/60 px-2 py-0.5 text-[10.5px] font-semibold text-[#34D399] hover:bg-[#10B981]/20"
                  >
                    View in Custom Charts →
                  </button>
                )}
              </div>
            )}

            {/* Clickable Legend Strip */}
            {result && result.series.length > 1 && (
              <div className="flex flex-wrap items-center gap-1.5 border-b border-[#1F2937]/70 bg-[#0B0F19]/30 px-4 py-2 text-[10.5px]">
                <span className="mr-1 text-[9.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  Legend:
                </span>
                {result.series.map((s) => {
                  const off = hiddenSeries.has(s.key);
                  return (
                    <button
                      key={s.key}
                      type="button"
                      onClick={() =>
                        setHiddenSeries((prev) => {
                          const next = new Set(prev);
                          if (next.has(s.key)) next.delete(s.key);
                          else next.add(s.key);
                          return next;
                        })
                      }
                      className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 transition-opacity ${
                        off
                          ? 'border-[#1F2937] text-[#6B7280] line-through opacity-50'
                          : 'border-[#1F2937] bg-[#0B0F19] text-[#D1D5DB]'
                      }`}
                    >
                      <span className="h-2 w-2 rounded-sm" style={{ backgroundColor: s.color }} />
                      <span className="max-w-[180px] truncate">{s.label}</span>
                    </button>
                  );
                })}
              </div>
            )}

            <div ref={chartAreaRef} className="p-3">
              {loading ? (
                <div className="flex h-[320px] items-center justify-center gap-2 text-xs text-[#9CA3AF]">
                  <Loader2 className="h-4 w-4 animate-spin text-[#06B6D4]" />
                  Querying DuckDB...
                </div>
              ) : error ? (
                <div className="flex items-center gap-2 rounded border border-[#EF4444]/40 bg-[#EF4444]/10 px-4 py-3 text-xs text-[#FCA5A5]">
                  <AlertCircle className="h-4 w-4 shrink-0 text-[#EF4444]" />
                  <span>{error}</span>
                </div>
              ) : !result ? (
                <div className="flex h-[300px] flex-col items-center justify-center gap-2 text-center text-xs text-[#9CA3AF]">
                  <Sparkles className="h-6 w-6 text-[#06B6D4]/60" />
                  <div>
                    Drop <strong>Measures (green)</strong> on Columns &amp; <strong>Dimensions (blue)</strong> on Rows for a Horizontal Tableau Table — or swap them for a Vertical Chart.
                  </div>
                </div>
              ) : result.layout === 'horizontal-grid' ? (
                renderHorizontalGrid()
              ) : result.layout === 'vertical-charts' ? (
                renderVerticalCharts()
              ) : (
                renderScatterCharts()
              )}
            </div>

            {/* Collapsible Data Table & Generated SQL Drawer */}
            {showDataDrawer && result && (
              <div className="border-t border-[#1F2937] bg-[#0B0F19]/50 p-3.5 space-y-3">
                <div>
                  <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[#22D3EE]">
                    Generated DuckDB SQL ({result.elapsedMs} ms)
                  </div>
                  <pre className="metric-num overflow-x-auto rounded border border-[#1F2937] bg-[#0B0F19] p-2.5 text-[10.5px] text-[#D1D5DB]">
                    {result.generatedSql}
                  </pre>
                </div>
                {result.rawRows.length > 0 && (
                  <div className="max-h-56 overflow-auto rounded border border-[#1F2937]">
                    <table className="w-full border-collapse text-left text-[11px]">
                      <thead className="sticky top-0 bg-[#111827]">
                        <tr className="border-b border-[#1F2937] text-[10px] uppercase text-[#9CA3AF]">
                          {Object.keys(result.rawRows[0]).map((col) => (
                            <th key={col} className="px-2.5 py-1.5">
                              {col}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1F2937]/60">
                        {result.rawRows.slice(0, 50).map((row, rIdx) => (
                          <tr key={rIdx}>
                            {Object.keys(result.rawRows[0]).map((col) => (
                              <td key={col} className="metric-num px-2.5 py-1 text-[#D1D5DB]">
                                {String(row[col] ?? '')}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
