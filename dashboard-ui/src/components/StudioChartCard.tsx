import React, { useEffect, useMemo, useRef, useState } from 'react';
import { BarChart2, Camera, Check, Download } from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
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
import { copyChartContainerAsPng } from '../utils/chartExport';

export type StudioChartType = 'grouped-bar' | 'stacked-bar' | 'line' | 'area' | 'scatter';

export interface StudioSeries {
  key: string;
  label: string;
  color: string;
}

export interface StudioScatterPoint {
  x: number;
  y: number;
  label: string;
  seriesKey: string;
  seriesLabel: string;
  samples: number;
}

export interface HorizontalTrack {
  key: string;
  label: string;
  subtitle: string;
  unit: string;
  maxVal: number;
}

export interface HorizontalGridRow {
  rowKey: string;
  cols: string[];
  trackValues: Record<string, Record<string, number>>;
}

export interface VerticalBand {
  bandKey: string;
  bandLabel: string;
  unit: string;
  maxVal: number;
  panels: { panelKey: string; rows: Record<string, string | number>[] }[];
}

export interface StudioQueryResult {
  layout: 'scatter' | 'horizontal-grid' | 'vertical-charts';
  mode: StudioChartType;
  series: StudioSeries[];
  xLabel?: string;
  yLabel?: string;
  panels?: { panelKey: string; points: StudioScatterPoint[] }[];
  rowDimHeaders?: string[];
  isFacetTracks?: boolean;
  tracks?: HorizontalTrack[];
  gridRows?: HorizontalGridRow[];
  xAxisLabel?: string;
  isFacetBands?: boolean;
  hasColPanes?: boolean;
  rowBands?: VerticalBand[];
  rawRows: Record<string, string | number>[];
  generatedSql: string;
  elapsedMs: number;
}

function fmtAxisNum(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(v / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k`;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function fmtBarVal(v: number, unit: string): string {
  const numStr = Number.isInteger(v)
    ? v.toLocaleString()
    : v.toLocaleString(undefined, { maximumFractionDigits: 1 });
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

export interface StudioChartCardProps {
  result: StudioQueryResult;
  title: string;
  scopeBadge?: string;
  axisScale?: 'shared' | 'independent';
  combineMeasures?: boolean;
  showSlaLine?: boolean;
  slaP95Ms?: number;
  theme: 'dark' | 'light';
  headerActions?: React.ReactNode;
  footerContent?: React.ReactNode;
}

export const StudioChartCard: React.FC<StudioChartCardProps> = ({
  result,
  title,
  scopeBadge,
  axisScale = 'shared',
  combineMeasures = false,
  showSlaLine = false,
  slaP95Ms = 0,
  theme,
  headerActions,
  footerContent,
}) => {
  const [hiddenSeries, setHiddenSeries] = useState<Set<string>>(new Set());
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'downloaded'>('idle');
  const [chartWidth, setChartWidth] = useState<number>(920);
  const [hoveredGridRow, setHoveredGridRow] = useState<{
    row: HorizontalGridRow;
    x: number;
    y: number;
  } | null>(null);
  const chartAreaRef = useRef<HTMLDivElement>(null);

  const isLight = theme === 'light';
  const gridStroke = isLight ? '#E2E8F0' : '#1F2937';
  const tickFill = isLight ? '#475569' : '#9CA3AF';
  const primaryTextFill = isLight ? '#0F172A' : '#E5E7EB';
  const mutedTextFill = isLight ? '#64748B' : '#9CA3AF';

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

  const visibleSeries = useMemo(
    () => (result.series || []).filter((s) => !hiddenSeries.has(s.key)),
    [result.series, hiddenSeries]
  );

  const handleCopyPng = async () => {
    const res = await copyChartContainerAsPng(chartAreaRef.current, title, theme);
    if (res === 'copied' || res === 'downloaded') {
      setCopyState(res);
      window.setTimeout(() => setCopyState('idle'), 1800);
    }
  };

  const handleExportCsv = () => {
    if (!result.rawRows || result.rawRows.length === 0) return;
    const cols = Object.keys(result.rawRows[0]);
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = [cols.join(','), ...result.rawRows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${title.replace(/[^a-z0-9]+/gi, '_').toLowerCase() || 'custom_chart'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const renderHorizontalGrid = () => {
    const headers = result.rowDimHeaders || [];
    const tracks = result.tracks || [];
    const gridRows = result.gridRows || [];
    if (gridRows.length === 0 || tracks.length === 0) {
      return (
        <div className="flex h-[220px] items-center justify-center text-xs text-[#9CA3AF]">
          No data in saved chart snapshot.
        </div>
      );
    }

    const isStacked = result.mode === 'stacked-bar';
    const numDimCols = headers.length;
    const totalW = Math.max(680, chartWidth);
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
    const valuePadRight = 64;
    const innerBarW = Math.max(100, singleTrackW - valuePadRight);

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
    const allTracksSameUnit =
      tracks.length > 1 && tracks.every((t) => t.unit === tracks[0].unit);
    const globalFacetMax = Math.max(...visibleTrackMaxes, 1);
    const trackCeilings = tracks.map((_, idx) =>
      computeNiceCeiling(
        axisScale === 'shared' && (result.isFacetTracks || allTracksSameUnit)
          ? globalFacetMax
          : visibleTrackMaxes[idx]
      )
    );

    const headerH = 30;
    const axisH = 42;
    const seriesCount = Math.max(1, visibleSeries.length);
    const barThickness = isStacked ? 16 : seriesCount <= 2 ? 12 : seriesCount <= 4 ? 9 : 7;
    const barGap = isStacked ? 0 : 2;
    const barsBlockH = isStacked ? barThickness : seriesCount * barThickness + (seriesCount - 1) * barGap;
    const rowH = Math.max(34, barsBlockH + 14);
    const bodyH = gridRows.length * rowH;
    const svgH = headerH + bodyH + axisH;

    const colX: number[] = [];
    let cx = 0;
    for (const w of colWidths) {
      colX.push(cx);
      cx += w;
    }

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
              >
                <rect
                  x={colX[leafColIdx]}
                  y={yTop}
                  width={totalW - colX[leafColIdx]}
                  height={rowH}
                  fill={isHovered ? hoverFill : 'transparent'}
                />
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
                <g>
                  <title>{row.cols.join(' › ')}</title>
                  {leafLines.map((ln, li) => (
                    <text
                      key={li}
                      x={colX[leafColIdx] + 8}
                      y={leafLines.length === 1 ? yTop + rowH / 2 + 3.5 : yTop + rowH / 2 - 2 + li * 12}
                      fill={primaryTextFill}
                      fontSize={10.5}
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {ln}
                    </text>
                  ))}
                </g>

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
                            <rect key={s.key} x={segX} y={barStartY} width={w} height={barThickness} fill={s.color} rx={1} />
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

                  return (
                    <g key={`${row.rowKey}-${tr.key}`}>
                      {visibleSeries.map((s, si) => {
                        const v = Number(vals[s.key] || 0);
                        const w = v > 0 ? Math.max(2, (v / ceil) * innerBarW) : 0;
                        const by = barStartY + si * (barThickness + barGap);
                        return (
                          <g key={s.key}>
                            {w > 0 && <rect x={tx} y={by} width={w} height={barThickness} fill={s.color} rx={2} />}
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

          {groupSpans.map((sp, idx) => {
            const yTop = headerH + sp.startRow * rowH;
            const colW = colWidths[sp.colIdx];
            const maxChars = Math.max(10, Math.floor((colW - 14) / 6.4));
            const lines = wrapLabelLines(sp.label, maxChars, sp.rowCount >= 2 ? 3 : 2);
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

          <line x1={0} y1={headerH + bodyH} x2={totalW} y2={headerH + bodyH} stroke={dividerStroke} strokeWidth={1} />
          {tracks.map((tr, ti) => {
            const tx = labelBlockW + ti * (singleTrackW + trackGap);
            const ceil = trackCeilings[ti] || 1;
            const ticks = [0, 0.25, 0.5, 0.75, 1];
            const showTrackSla = showSlaLine && slaP95Ms > 0 && tr.unit === 'ms' && slaP95Ms <= ceil;
            const slaX = tx + (slaP95Ms / ceil) * innerBarW;
            return (
              <g key={`axis-${tr.key}`}>
                {showTrackSla && (
                  <g>
                    <line
                      x1={slaX}
                      y1={headerH}
                      x2={slaX}
                      y2={headerH + bodyH}
                      stroke="#EF4444"
                      strokeWidth={1.25}
                      strokeDasharray="4 4"
                    />
                    <text
                      x={slaX + 3}
                      y={headerH + 11}
                      fill="#EF4444"
                      fontSize={9}
                      fontWeight={600}
                      fontFamily="JetBrains Mono, monospace"
                    >
                      SLA {slaP95Ms}ms
                    </text>
                  </g>
                )}
                {ticks.map((frac, k) => (
                  <text
                    key={k}
                    x={tx + frac * innerBarW}
                    y={headerH + bodyH + 15}
                    textAnchor={k === 0 ? 'start' : k === ticks.length - 1 ? 'end' : 'middle'}
                    fill={tickFill}
                    fontSize={9.5}
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {fmtAxisNum(ceil * frac)}
                  </text>
                ))}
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

  const renderVerticalCharts = () => {
    const bands = result.rowBands || [];
    if (bands.length === 0) return null;
    const allBandsSameUnit = bands.length > 1 && bands.every((b) => b.unit === bands[0].unit);
    const globalBandMax = Math.max(...bands.map((b) => b.maxVal || 0), 1);
    const isCombined = !result.isFacetBands && allBandsSameUnit && combineMeasures;
    const rtSlaActive = showSlaLine && slaP95Ms > 0;

    const COMBINED_PALETTE = ['#06B6D4', '#F59E0B', '#A855F7', '#10B981', '#EC4899', '#3B82F6', '#F97316', '#14B8A6'];
    const combinedSeries: StudioSeries[] = [];
    const effectiveBands: typeof bands = isCombined
      ? (() => {
          const basePanels = bands[0].panels || [];
          const singleSeries = visibleSeries.length <= 1;
          let colorIdx = 0;
          for (const b of bands) {
            for (const s of visibleSeries) {
              combinedSeries.push({
                key: `${b.bandKey}__${s.key}`,
                label: singleSeries ? b.bandLabel : `${s.label} · ${b.bandLabel}`,
                color: COMBINED_PALETTE[colorIdx % COMBINED_PALETTE.length],
              });
              colorIdx += 1;
            }
          }
          const mergedPanels = basePanels.map((bp, pIdx) => {
            const rowsByX = new Map<string, Record<string, string | number>>();
            const xOrder: string[] = [];
            for (const b of bands) {
              const p = b.panels[pIdx];
              if (!p) continue;
              for (const r of p.rows) {
                const xKey = String(r.x ?? '');
                if (!rowsByX.has(xKey)) {
                  rowsByX.set(xKey, { x: xKey });
                  xOrder.push(xKey);
                }
                const target = rowsByX.get(xKey)!;
                for (const s of visibleSeries) {
                  if (r[s.key] !== undefined) {
                    target[`${b.bandKey}__${s.key}`] = r[s.key];
                  }
                }
              }
            }
            return {
              panelKey: bp.panelKey,
              rows: xOrder.map((xk) => rowsByX.get(xk)!),
            };
          });
          let combinedMaxVal = globalBandMax;
          if (result.mode === 'stacked-bar') {
            combinedMaxVal = 1;
            for (const p of mergedPanels) {
              for (const r of p.rows) {
                let rowSum = 0;
                for (const cs of combinedSeries) {
                  const v = Number(r[cs.key]);
                  if (Number.isFinite(v) && v > 0) rowSum += v;
                }
                if (rowSum > combinedMaxVal) combinedMaxVal = rowSum;
              }
            }
          }
          return [
            {
              bandKey: 'combined',
              bandLabel: bands.map((b) => b.bandLabel).join(' + '),
              unit: bands[0].unit,
              maxVal: combinedMaxVal,
              panels: mergedPanels,
            },
          ];
        })()
      : bands;

    return (
      <div className="space-y-3">
        {isCombined && combinedSeries.length > 0 && (
          <div className="flex flex-wrap items-center gap-3 rounded border border-[#1F2937]/80 bg-[#0B0F19]/40 px-3 py-1.5 text-[10.5px] text-[#D1D5DB]">
            <span className="text-[9.5px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Combined Measures:
            </span>
            {combinedSeries.map((cs) => (
              <span key={cs.key} className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: cs.color }} />
                <span>{cs.label}</span>
              </span>
            ))}
          </div>
        )}
        {effectiveBands.map((band, bandIdx) => {
          const shareAcrossBands = !isCombined && axisScale === 'shared' && (result.isFacetBands || allBandsSameUnit);
          const bandCeil = shareAcrossBands
            ? Math.max(1, Math.ceil(globalBandMax * 1.12))
            : Math.max(1, Math.ceil((band.maxVal || 1) * 1.12));
          const multiPanel = band.panels.length > 1;
          const showXTitle = Boolean(result.xAxisLabel) && bandIdx === effectiveBands.length - 1;
          const activeBandSeries = isCombined ? combinedSeries : visibleSeries;
          const showSlaRef = rtSlaActive && band.unit === 'ms';

          return (
            <div
              key={band.bandKey}
              data-band-title={band.bandLabel}
              className={bands.length > 1 ? 'rounded-md border border-[#1F2937]/80 bg-[#0B0F19]/25 p-2' : ''}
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
                  const baseXAxisHeight = verticalLabels
                    ? Math.min(175, Math.max(48, Math.ceil(maxLabelChars * 5.8) + 14))
                    : 34;
                  const xAxisHeight = baseXAxisHeight + (showXTitle ? 20 : 0);
                  const panelChartHeight = (bands.length > 1 ? 190 : 275) + xAxisHeight;
                  const commonX = (
                    <XAxis
                      dataKey="x"
                      interval={panel.rows.length > 24 ? Math.floor(panel.rows.length / 12) : 0}
                      height={xAxisHeight}
                      axisLine={{ stroke: gridStroke }}
                      tickLine={false}
                      label={
                        showXTitle
                          ? {
                              value: result.xAxisLabel,
                              position: 'insideBottom',
                              offset: -2,
                              fill: mutedTextFill,
                              fontSize: 10,
                              fontWeight: 600,
                            }
                          : undefined
                      }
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
                        axisScale === 'shared' && (multiPanel || shareAcrossBands)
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
                  const nonEmptyPanelSeries = activeBandSeries.filter((s) =>
                    panel.rows.some((r) => Number(r[s.key] || 0) !== 0)
                  );
                  const panelSeries = nonEmptyPanelSeries.length > 0 ? nonEmptyPanelSeries : activeBandSeries;
                  const slaRefEl = showSlaRef ? (
                    <ReferenceLine
                      y={slaP95Ms}
                      stroke="#EF4444"
                      strokeDasharray="5 3"
                      strokeWidth={1.4}
                      label={
                        pIdx === band.panels.length - 1
                          ? {
                              value: `SLA (${slaP95Ms.toLocaleString()}ms)`,
                              position: 'insideTopRight',
                              fill: '#EF4444',
                              fontSize: 9.5,
                            }
                          : undefined
                      }
                    />
                  ) : null;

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
                        <div className={`mb-1 text-xs font-bold text-[#F9FAFB] ${showY ? 'pl-14' : 'pl-4'}`}>
                          {panel.panelKey}
                        </div>
                      )}
                      <div style={{ height: panelChartHeight }} className="w-full">
                        <ResponsiveContainer width="100%" height="100%">
                          {result.mode === 'line' ? (
                            <LineChart data={panel.rows} margin={{ top: 10, right: 16, left: showY ? 4 : 16, bottom: 8 }}>
                              <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                              {commonX}
                              {commonY}
                              {commonTooltip}
                              {slaRefEl}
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
                            <AreaChart data={panel.rows} margin={{ top: 10, right: 16, left: showY ? 4 : 16, bottom: 8 }}>
                              <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                              {commonX}
                              {commonY}
                              {commonTooltip}
                              {slaRefEl}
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
                            <BarChart data={panel.rows} margin={{ top: 10, right: 16, left: showY ? 4 : 16, bottom: 8 }}>
                              <CartesianGrid stroke={gridStroke} strokeDasharray="3 3" vertical={false} />
                              {commonX}
                              {commonY}
                              {commonTooltip}
                              {slaRefEl}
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

  const renderScatterCharts = () => {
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
          const isIndependent = axisScale === 'independent';
          const showY = idx === 0 || isIndependent;
          const panelMaxY = isIndependent
            ? Math.max(1, ...panel.points.map((pt) => Number(pt.y) || 0))
            : maxY;
          const panelCeilY = isIndependent ? Math.max(1, Math.ceil(panelMaxY * 1.12)) : ceilY;
          return (
            <div
              key={panel.panelKey}
              data-panel-title={multiPanel ? panel.panelKey : undefined}
              className={multiPanel ? (showY ? 'min-w-[320px] flex-[1.15] p-2' : 'min-w-[260px] flex-1 p-2') : 'w-full'}
            >
              {multiPanel && (
                <div className="mb-1 text-center text-xs font-semibold text-[#F9FAFB]">{panel.panelKey}</div>
              )}
              <div className="h-[340px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <ScatterChart margin={{ top: 14, right: 16, left: showY ? 8 : 16, bottom: 24 }}>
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
                      domain={[0, panelCeilY]}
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
    <div className="rounded-lg border border-[#1F2937] bg-[#111827] overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1F2937] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <BarChart2 className="h-4 w-4 shrink-0 text-[#06B6D4]" />
          <span className="truncate text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]" title={title}>
            {title}
          </span>
          {scopeBadge && (
            <span className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10px] text-[#9CA3AF]">
              {scopeBadge}
            </span>
          )}
        </div>
        <div className="no-print flex items-center gap-1.5 shrink-0">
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
          {result.rawRows && result.rawRows.length > 0 && (
            <button
              type="button"
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
            >
              <Download className="h-3 w-3" />
              CSV
            </button>
          )}
          {headerActions}
        </div>
      </div>

      {result.series && result.series.length > 1 && (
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
        {result.layout === 'horizontal-grid'
          ? renderHorizontalGrid()
          : result.layout === 'vertical-charts'
          ? renderVerticalCharts()
          : renderScatterCharts()}
      </div>

      {footerContent}
    </div>
  );
};
