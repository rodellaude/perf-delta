import React, { useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  Eye,
  EyeOff,
  FlaskConical,
  Loader2,
  MessageSquarePlus,
  Pencil,
  PieChart,
  PlusCircle,
  Save,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { AppHistogramCard } from './DiagnosticChartsView';
import { AppThroughputCard } from './ThroughputDiagnosticTab';
import { AppRtOverTimeCard } from './RtOverTimeDiagnosticTab';
import {
  AppErrorsOverTimeCard,
  AppLatencyBreakdownCard,
  AppNetworkPayloadCard,
  AppPercentileProfileCard,
  AppScalabilityCard,
  AppTopBottlenecksCard,
} from './AdvancedDiagnosticTabs';
import { StudioChartCard, StudioQueryResult } from './StudioChartCard';
import { PerformanceTestRun } from '../types/performance';
import {
  AppErrorsOverTimeData,
  AppHistogramData,
  AppLatencyBreakdownData,
  AppNetworkPayloadData,
  AppPercentileProfileData,
  AppRtOverTimeData,
  AppScalabilityData,
  AppThroughputData,
  AppTopBottlenecksData,
  ChartObservationPayload,
  DiagnosticErrorsOverTimePayload,
  DiagnosticHistogramPayload,
  DiagnosticLatencyBreakdownPayload,
  DiagnosticNetworkPayloadPayload,
  DiagnosticPercentilesPayload,
  DiagnosticRtOverTimePayload,
  DiagnosticScalabilityPayload,
  DiagnosticThroughputPayload,
  DiagnosticTopBottlenecksPayload,
  LegendByMode,
  SavedDiagnosticChart,
} from '../utils/offlineData';

interface CustomChartsViewProps {
  run: PerformanceTestRun;
  charts: SavedDiagnosticChart[];
  showInReport: boolean;
  isAdmin: boolean;
  offlineMode: boolean;
  theme: 'dark' | 'light';
  onToggleShowInReport: (next: boolean) => Promise<void>;
  onDeleteChart: (chartId: string) => Promise<void>;
  onUpdateObservation: (chartId: string, obs: ChartObservationPayload | null) => void;
  onEditInStudio?: (chart: SavedDiagnosticChart) => void;
  onRenameChart?: (chartId: string, nextTitle: string) => Promise<void>;
  onReorderCharts?: (chartIds: string[]) => Promise<void>;
  onOpenBuilder: () => void;
}

function shortRunCode(r: PerformanceTestRun): string {
  const m = r.name.match(/#([^\s]+)$/);
  return m ? `#${m[1]}` : `#${r.id.replace(/^vault-[a-z0-9_]+-/i, '')}`;
}

function renderBoldText(text: string): React.ReactNode {
  const parts = text.split(/(\*\*.*?\*\*)/g);
  return parts.map((part, idx) =>
    part.startsWith('**') && part.endsWith('**') ? (
      <strong key={idx} className="font-semibold text-[#F9FAFB]">
        {part.slice(2, -2)}
      </strong>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    )
  );
}

const ChartObservationPanel: React.FC<{
  chart: SavedDiagnosticChart;
  isAdmin: boolean;
  offlineMode: boolean;
  onUpdateObservation: (chartId: string, obs: ChartObservationPayload | null) => void;
}> = ({ chart, isAdmin, offlineMode, onUpdateObservation }) => {
  const obs = chart.observation ?? null;
  const canEdit = isAdmin && !offlineMode;

  const [loadingAi, setLoadingAi] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [editText, setEditText] = useState('');
  const [savingManual, setSavingManual] = useState(false);
  const [showRefine, setShowRefine] = useState(false);
  const [refineNotes, setRefineNotes] = useState('');

  if (!obs && !canEdit) return null;

  const startEditing = () => {
    setEditText((obs?.paragraphs || []).join('\n'));
    setShowRefine(false);
    setAiError(null);
    setIsEditing(true);
  };

  const handleSaveManual = async () => {
    setSavingManual(true);
    setAiError(null);
    try {
      const paragraphs = editText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const res = await fetch(
        `/api/diagnostic-charts/${encodeURIComponent(chart.chartId)}/observation`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paragraphs }),
        }
      );
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      onUpdateObservation(chart.chartId, data.observation ?? null);
      setIsEditing(false);
    } catch (err: unknown) {
      setAiError(err instanceof Error ? err.message : 'Failed to save observation.');
    } finally {
      setSavingManual(false);
    }
  };

  const handleGenerateAi = async (notes?: string) => {
    setLoadingAi(true);
    setAiError(null);
    try {
      const res = await fetch(
        `/api/diagnostic-charts/${encodeURIComponent(chart.chartId)}/observation/ai`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            customNotes: notes || '',
            existingParagraphs: notes && obs ? obs.paragraphs : [],
          }),
        }
      );
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.reason || data.error || `HTTP ${res.status}`);
      }
      onUpdateObservation(chart.chartId, data.observation);
      setShowRefine(false);
      setRefineNotes('');
      setIsEditing(false);
    } catch (err: unknown) {
      setAiError(err instanceof Error ? err.message : 'AI observation generation failed.');
    } finally {
      setLoadingAi(false);
    }
  };

  const renderLines = (lines: string[]) => {
    const nodes: React.ReactNode[] = [];
    let bullets: string[] = [];
    const flush = (key: string) => {
      if (bullets.length === 0) return;
      nodes.push(
        <ul key={key} className="list-disc space-y-1 pl-5 text-xs text-[#D1D5DB]">
          {bullets.map((b, i) => (
            <li key={i}>{renderBoldText(b)}</li>
          ))}
        </ul>
      );
      bullets = [];
    };
    lines.forEach((line, idx) => {
      if (/^[-*•]\s+/.test(line)) {
        bullets.push(line.replace(/^[-*•]\s+/, '').trim());
      } else {
        flush(`b-${idx}`);
        nodes.push(
          <p key={`p-${idx}`} className="text-xs leading-relaxed text-[#D1D5DB]">
            {renderBoldText(line)}
          </p>
        );
      }
    });
    flush('b-end');
    return nodes;
  };

  return (
    <div className="border-t border-[#1F2937] bg-[#0B0F19]/45 px-4 py-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#22D3EE]">
            Observation
          </span>
          {isAdmin && obs && (
            <span className="rounded border border-[#06B6D4]/30 bg-[#06B6D4]/10 px-1.5 py-0.5 text-[9.5px] font-medium text-[#22D3EE]">
              {obs.provider === 'Manual' ? 'Manual' : `✨ ${obs.provider}`}
            </span>
          )}
          {isAdmin && obs?.updatedBy && (
            <span className="text-[10px] text-[#9CA3AF]">
              Updated by {obs.updatedBy}
              {obs.updatedAt ? ` · ${obs.updatedAt.slice(0, 16).replace('T', ' ')} UTC` : ''}
            </span>
          )}
        </div>

        {canEdit && !isEditing && (
          <div className="no-print flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={loadingAi}
              onClick={() => handleGenerateAi()}
              className="inline-flex items-center gap-1 rounded border border-[#06B6D4]/40 bg-[#06B6D4]/15 px-2 py-0.5 text-[10.5px] font-semibold text-[#22D3EE] hover:bg-[#06B6D4]/25 disabled:opacity-50"
            >
              {loadingAi ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Sparkles className="h-3 w-3" />
              )}
              <span>{obs ? 'Regenerate AI' : 'Generate AI'}</span>
            </button>
            <button
              type="button"
              disabled={loadingAi}
              onClick={() => setShowRefine((v) => !v)}
              className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#111827] px-2 py-0.5 text-[10.5px] font-medium text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
            >
              <MessageSquarePlus className="h-3 w-3" />
              <span>Refine</span>
            </button>
            <button
              type="button"
              disabled={loadingAi}
              onClick={startEditing}
              className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#111827] px-2 py-0.5 text-[10.5px] font-medium text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
            >
              <Pencil className="h-3 w-3" />
              <span>Edit</span>
            </button>
          </div>
        )}
      </div>

      {aiError && (
        <div className="flex items-center gap-1.5 rounded border border-[#EF4444]/40 bg-[#EF4444]/10 px-2.5 py-1.5 text-[11px] text-[#FCA5A5]">
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#EF4444]" />
          <span>{aiError}</span>
        </div>
      )}

      {showRefine && canEdit && !isEditing && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (refineNotes.trim()) handleGenerateAi(refineNotes.trim());
          }}
          className="no-print flex flex-wrap items-center gap-2 rounded border border-[#1F2937] bg-[#111827] p-2"
        >
          <input
            type="text"
            value={refineNotes}
            onChange={(e) => setRefineNotes(e.target.value)}
            placeholder="Add context or instructions for AI (e.g. 'Mention cache warm-up caused the bimodal peak')..."
            className="min-w-[240px] flex-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2.5 py-1 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
          />
          <button
            type="submit"
            disabled={loadingAi || !refineNotes.trim()}
            className="inline-flex items-center gap-1 rounded border border-[#06B6D4]/40 bg-[#06B6D4]/15 px-2.5 py-1 text-[11px] font-semibold text-[#22D3EE] hover:bg-[#06B6D4]/25 disabled:opacity-45"
          >
            {loadingAi ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />}
            Apply with AI
          </button>
        </form>
      )}

      {isEditing && canEdit ? (
        <div className="no-print space-y-2">
          <textarea
            rows={4}
            value={editText}
            onChange={(e) => setEditText(e.target.value)}
            placeholder="Write observations here (start lines with '- ' for bullets, use **text** for bold)..."
            className="w-full rounded border border-[#374151] bg-[#111827] px-3 py-2 text-xs text-[#F9FAFB] placeholder-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
          />
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setIsEditing(false)}
              className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#111827] px-2.5 py-1 text-[11px] font-medium text-[#9CA3AF] hover:text-[#F9FAFB]"
            >
              <X className="h-3 w-3" />
              Cancel
            </button>
            <button
              type="button"
              disabled={savingManual}
              onClick={handleSaveManual}
              className="inline-flex items-center gap-1 rounded border border-[#10B981]/40 bg-[#10B981]/15 px-2.5 py-1 text-[11px] font-semibold text-[#34D399] hover:bg-[#10B981]/25 disabled:opacity-50"
            >
              {savingManual ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Save className="h-3 w-3" />
              )}
              Save Observation
            </button>
          </div>
        </div>
      ) : obs && obs.paragraphs.length > 0 ? (
        <div className="space-y-1.5">{renderLines(obs.paragraphs)}</div>
      ) : (
        <p className="text-[11px] italic text-[#9CA3AF]">
          No observation added yet. Click <strong>Generate AI</strong> or <strong>Edit</strong> to
          document key findings for this chart.
        </p>
      )}
    </div>
  );
};

export const CustomChartsView: React.FC<CustomChartsViewProps> = ({
  run,
  charts,
  showInReport,
  isAdmin,
  offlineMode,
  theme,
  onToggleShowInReport,
  onDeleteChart,
  onUpdateObservation,
  onEditInStudio,
  onRenameChart,
  onReorderCharts,
  onOpenBuilder,
}) => {
  const [toggling, setToggling] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState<string>('');
  const [savingRename, setSavingRename] = useState<boolean>(false);
  const [reordering, setReordering] = useState<boolean>(false);
  const currentLabel = shortRunCode(run);
  const rtSlaEnabled = run.sla.rtEnabled !== false;

  const handleMove = async (index: number, dir: -1 | 1) => {
    if (!onReorderCharts || reordering) return;
    const target = index + dir;
    if (target < 0 || target >= charts.length) return;
    const ids = charts.map((c) => c.chartId);
    const [moved] = ids.splice(index, 1);
    ids.splice(target, 0, moved);
    setReordering(true);
    try {
      await onReorderCharts(ids);
    } finally {
      setReordering(false);
    }
  };

  const handleSaveRename = async (chartId: string) => {
    const trimmed = renameDraft.trim();
    if (!trimmed || !onRenameChart || savingRename) return;
    setSavingRename(true);
    try {
      await onRenameChart(chartId, trimmed);
      setRenamingId(null);
      setRenameDraft('');
    } finally {
      setSavingRename(false);
    }
  };

  const handleToggle = async (next: boolean) => {
    setToggling(true);
    try {
      await onToggleShowInReport(next);
    } finally {
      setToggling(false);
    }
  };

  const handleDelete = async (chartId: string) => {
    setDeletingId(chartId);
    try {
      await onDeleteChart(chartId);
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="space-y-3">
      {/* Header Bar */}
      <div className="rounded-lg border border-[#1F2937] bg-[#111827] p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <PieChart className="h-4 w-4 text-[#06B6D4]" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
                Additional Charts
              </h2>
              <span className="metric-num rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10px] text-[#9CA3AF]">
                {charts.length} {charts.length === 1 ? 'chart' : 'charts'}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-[#9CA3AF]">
              Curated diagnostic charts and engineering observations attached to this test run.
            </p>
          </div>

          {isAdmin && !offlineMode && (
            <div className="no-print flex flex-wrap items-center gap-2">
              <label
                className={`inline-flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
                  showInReport
                    ? 'border-[#10B981]/45 bg-[#10B981]/12 text-[#34D399]'
                    : 'border-[#1F2937] bg-[#0B0F19] text-[#9CA3AF] hover:border-[#374151]'
                }`}
                title="When ON, Additional Charts is shown to viewers on the web server and included in exported offline HTML reports."
              >
                <input
                  type="checkbox"
                  checked={showInReport}
                  disabled={toggling}
                  onChange={(e) => handleToggle(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-[#374151] bg-[#111827] text-[#10B981] focus:ring-[#10B981]"
                />
                {showInReport ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                <span>Show in Report &amp; HTML Export</span>
                <span
                  className={`rounded px-1.5 py-0.5 text-[9.5px] font-semibold uppercase ${
                    showInReport
                      ? 'bg-[#10B981]/20 text-[#34D399]'
                      : 'bg-[#1F2937] text-[#9CA3AF]'
                  }`}
                >
                  {showInReport ? 'ON' : 'OFF'}
                </span>
              </label>

              <button
                type="button"
                onClick={onOpenBuilder}
                className="inline-flex items-center gap-1.5 rounded border border-[#06B6D4]/45 bg-[#06B6D4]/15 px-2.5 py-1.5 text-[11px] font-semibold text-[#22D3EE] hover:bg-[#06B6D4]/25 transition-colors"
              >
                <PlusCircle className="h-3.5 w-3.5" />
                <span>Build New Chart</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Saved Chart Cards */}
      {charts.length === 0 ? (
        <div className="rounded-lg border border-[#1F2937] bg-[#111827] px-6 py-14 text-center space-y-2">
          <div className="text-xs font-medium text-[#D1D5DB]">
            No additional charts have been added to this run yet.
          </div>
          {isAdmin && !offlineMode && (
            <div>
              <button
                type="button"
                onClick={onOpenBuilder}
                className="mt-1 inline-flex items-center gap-1.5 rounded border border-[#06B6D4]/45 bg-[#06B6D4]/15 px-3 py-1.5 text-xs font-semibold text-[#22D3EE] hover:bg-[#06B6D4]/25"
              >
                <PlusCircle className="h-3.5 w-3.5" />
                Open Diagnostic Charts Builder
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {charts.map((chart, chartIdx) => {
            const renderAdminActions = (includeEditInStudio: boolean) =>
              isAdmin && !offlineMode ? (
                <div className="inline-flex items-center gap-1">
                  {charts.length > 1 && onReorderCharts && (
                    <>
                      <button
                        type="button"
                        disabled={reordering || chartIdx === 0}
                        onClick={() => handleMove(chartIdx, -1)}
                        className="rounded border border-[#1F2937] bg-[#0B0F19] p-1 text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE] disabled:opacity-35"
                        title="Move chart up"
                      >
                        <ArrowUp className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        disabled={reordering || chartIdx === charts.length - 1}
                        onClick={() => handleMove(chartIdx, 1)}
                        className="rounded border border-[#1F2937] bg-[#0B0F19] p-1 text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE] disabled:opacity-35"
                        title="Move chart down"
                      >
                        <ArrowDown className="h-3 w-3" />
                      </button>
                    </>
                  )}
                  {onRenameChart && (
                    <button
                      type="button"
                      onClick={() => {
                        setRenamingId(chart.chartId);
                        setRenameDraft(chart.title);
                      }}
                      className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-1 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
                      title="Rename chart title"
                    >
                      <Pencil className="h-3 w-3" />
                      Rename
                    </button>
                  )}
                  {includeEditInStudio && onEditInStudio && (
                    <button
                      type="button"
                      onClick={() => onEditInStudio(chart)}
                      className="inline-flex items-center gap-1 rounded border border-[#06B6D4]/40 bg-[#06B6D4]/12 px-2 py-1 text-[10.5px] font-semibold text-[#22D3EE] hover:bg-[#06B6D4]/25"
                      title="Re-open in Chart Studio to modify shelves, filters, or granularity"
                    >
                      <FlaskConical className="h-3 w-3" />
                      Edit in Studio
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={deletingId === chart.chartId}
                    onClick={() => handleDelete(chart.chartId)}
                    className="inline-flex items-center gap-1 rounded border border-[#EF4444]/35 bg-[#EF4444]/10 px-2 py-1 text-[10.5px] font-medium text-[#FCA5A5] hover:bg-[#EF4444]/20 disabled:opacity-50 transition-colors"
                    title="Delete this custom chart from the report"
                  >
                    {deletingId === chart.chartId ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Trash2 className="h-3 w-3" />
                    )}
                    Delete
                  </button>
                </div>
              ) : undefined;

            const renameBar =
              renamingId === chart.chartId && isAdmin && !offlineMode ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleSaveRename(chart.chartId);
                  }}
                  className="no-print flex flex-wrap items-center gap-2 rounded-md border border-[#06B6D4]/40 bg-[#0B0F19] px-3 py-2 text-xs"
                >
                  <span className="text-[10.5px] font-semibold uppercase tracking-wider text-[#22D3EE]">
                    Rename Title:
                  </span>
                  <input
                    type="text"
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    autoFocus
                    className="min-w-[240px] flex-1 rounded border border-[#374151] bg-[#111827] px-2.5 py-1 text-xs text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={savingRename || !renameDraft.trim()}
                    className="inline-flex items-center gap-1 rounded border border-[#10B981]/45 bg-[#10B981]/15 px-2.5 py-1 text-[11px] font-semibold text-[#34D399] hover:bg-[#10B981]/25 disabled:opacity-45"
                  >
                    {savingRename ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
                    Save
                  </button>
                  <button
                    type="button"
                    onClick={() => setRenamingId(null)}
                    className="rounded border border-[#1F2937] bg-[#111827] px-2 py-1 text-[11px] text-[#9CA3AF] hover:text-[#F9FAFB]"
                  >
                    Cancel
                  </button>
                </form>
              ) : null;

            if (chart.chartType === 'chart-studio') {
              const studioData = chart.data as StudioQueryResult;
              return (
                <div key={chart.chartId} className="space-y-1.5">
                  {renameBar}
                  <StudioChartCard
                    result={studioData}
                    title={chart.title}
                    scopeBadge={chart.scopeLabel && chart.scopeLabel !== chart.title ? chart.scopeLabel : undefined}
                    axisScale={chart.config?.axisScale || 'shared'}
                    combineMeasures={Boolean(chart.config?.combineMeasures)}
                    showSlaLine={Boolean(chart.config?.showSlaLine)}
                    slaP95Ms={rtSlaEnabled ? run.sla.p95Ms : 0}
                    theme={theme}
                    headerActions={renderAdminActions(true)}
                    footerContent={
                      <ChartObservationPanel
                        chart={chart}
                        isAdmin={isAdmin}
                        offlineMode={offlineMode}
                        onUpdateObservation={onUpdateObservation}
                      />
                    }
                  />
                </div>
              );
            }

            if (chart.chartType === 'throughput') {
              const tpData = chart.data as DiagnosticThroughputPayload | undefined;
              const tpApps: AppThroughputData[] = tpData?.apps || [];
              return (
                <div key={chart.chartId} className="space-y-2">
                  {renameBar}
                  {tpApps.map((appData, idx) => (
                    <AppThroughputCard
                      key={`${chart.chartId}-${appData.appName}`}
                      appData={appData}
                      currentLabel={currentLabel}
                      bucketSecs={chart.config?.bucketSecs ?? tpData?.bucketSecs ?? 60}
                      unitMode={chart.config?.unitMode || 'bucket'}
                      xMode={chart.config?.xMode ?? tpData?.xMode ?? 'elapsed'}
                      chartStyle={chart.config?.chartStyle || 'line'}
                      compareMode={chart.config?.compareMode || 'overlay'}
                      legendBy={(chart.config?.legendBy ?? tpData?.legendBy ?? 'testId') as LegendByMode}
                      theme={theme}
                      customTitle={
                        tpApps.length > 1 ? `${chart.title} — ${appData.appName}` : chart.title
                      }
                      scopeBadge={
                        chart.scopeLabel && chart.scopeLabel !== 'All Applications'
                          ? chart.scopeLabel
                          : undefined
                      }
                      headerActions={idx === 0 ? renderAdminActions(false) : undefined}
                      footerContent={
                        idx === tpApps.length - 1 ? (
                          <ChartObservationPanel
                            chart={chart}
                            isAdmin={isAdmin}
                            offlineMode={offlineMode}
                            onUpdateObservation={onUpdateObservation}
                          />
                        ) : undefined
                      }
                    />
                  ))}
                </div>
              );
            }

            if (chart.chartType === 'rt-over-time') {
              const rtData = chart.data as DiagnosticRtOverTimePayload | undefined;
              const rtApps: AppRtOverTimeData[] = rtData?.apps || [];
              return (
                <div key={chart.chartId} className="space-y-2">
                  {renameBar}
                  {rtApps.map((appData, idx) => (
                    <AppRtOverTimeCard
                      key={`${chart.chartId}-${appData.appName}`}
                      appData={appData}
                      currentLabel={currentLabel}
                      granularity={chart.config?.granularity ?? rtData?.granularity ?? 'aggregated'}
                      bucketSecs={chart.config?.bucketSecs ?? rtData?.bucketSecs ?? 60}
                      xMode={chart.config?.xMode ?? rtData?.xMode ?? 'elapsed'}
                      metrics={chart.config?.metrics || ['p95Ms', 'p50Ms']}
                      aggStyle={chart.config?.chartStyle === 'area' ? 'area' : 'line'}
                      compareMode={chart.config?.compareMode || 'side-by-side'}
                      yCapMode={chart.config?.yCapMode || 'none'}
                      legendBy={chart.config?.legendBy ?? rtData?.legendBy ?? 'testId'}
                      slaP95Ms={run.sla.p95Ms}
                      rtSlaEnabled={rtSlaEnabled}
                      theme={theme}
                      customTitle={
                        rtApps.length > 1 ? `${chart.title} — ${appData.appName}` : chart.title
                      }
                      scopeBadge={
                        chart.scopeLabel && chart.scopeLabel !== 'All Applications'
                          ? chart.scopeLabel
                          : undefined
                      }
                      headerActions={idx === 0 ? renderAdminActions(false) : undefined}
                      footerContent={
                        idx === rtApps.length - 1 ? (
                          <ChartObservationPanel
                            chart={chart}
                            isAdmin={isAdmin}
                            offlineMode={offlineMode}
                            onUpdateObservation={onUpdateObservation}
                          />
                        ) : undefined
                      }
                    />
                  ))}
                </div>
              );
            }

            if (chart.chartType === 'latency-breakdown') {
              const lbData = chart.data as DiagnosticLatencyBreakdownPayload | undefined;
              const lbApps: AppLatencyBreakdownData[] = lbData?.apps || [];
              return (
                <div key={chart.chartId} className="space-y-2">
                  {renameBar}
                  {lbApps.map((appData, idx) => (
                    <AppLatencyBreakdownCard
                      key={`${chart.chartId}-${appData.appName}`}
                      appData={appData}
                      currentLabel={currentLabel}
                      viewMode={chart.config?.viewMode ?? lbData?.viewMode ?? 'over-time'}
                      bucketSecs={chart.config?.bucketSecs ?? lbData?.bucketSecs ?? 60}
                      xMode={chart.config?.xMode ?? lbData?.xMode ?? 'elapsed'}
                      theme={theme}
                      customTitle={lbApps.length > 1 ? `${chart.title} — ${appData.appName}` : chart.title}
                      scopeBadge={chart.scopeLabel && chart.scopeLabel !== 'All Applications' ? chart.scopeLabel : undefined}
                      headerActions={idx === 0 ? renderAdminActions(false) : undefined}
                      footerContent={
                        idx === lbApps.length - 1 ? (
                          <ChartObservationPanel chart={chart} isAdmin={isAdmin} offlineMode={offlineMode} onUpdateObservation={onUpdateObservation} />
                        ) : undefined
                      }
                    />
                  ))}
                </div>
              );
            }

            if (chart.chartType === 'scalability') {
              const scData = chart.data as DiagnosticScalabilityPayload | undefined;
              const scApps: AppScalabilityData[] = scData?.apps || [];
              return (
                <div key={chart.chartId} className="space-y-2">
                  {renameBar}
                  {scApps.map((appData, idx) => (
                    <AppScalabilityCard
                      key={`${chart.chartId}-${appData.appName}`}
                      appData={appData}
                      currentLabel={currentLabel}
                      xAxisMode={chart.config?.xAxisMode ?? scData?.xAxisMode ?? 'vus'}
                      bucketSecs={chart.config?.bucketSecs ?? scData?.bucketSecs ?? 60}
                      slaP95Ms={run.sla.p95Ms}
                      rtSlaEnabled={rtSlaEnabled}
                      theme={theme}
                      customTitle={scApps.length > 1 ? `${chart.title} — ${appData.appName}` : chart.title}
                      scopeBadge={chart.scopeLabel && chart.scopeLabel !== 'All Applications' ? chart.scopeLabel : undefined}
                      headerActions={idx === 0 ? renderAdminActions(false) : undefined}
                      footerContent={
                        idx === scApps.length - 1 ? (
                          <ChartObservationPanel chart={chart} isAdmin={isAdmin} offlineMode={offlineMode} onUpdateObservation={onUpdateObservation} />
                        ) : undefined
                      }
                    />
                  ))}
                </div>
              );
            }

            if (chart.chartType === 'percentiles') {
              const pcData = chart.data as DiagnosticPercentilesPayload | undefined;
              const pcApps: AppPercentileProfileData[] = pcData?.apps || [];
              return (
                <div key={chart.chartId} className="space-y-2">
                  {renameBar}
                  {pcApps.map((appData, idx) => (
                    <AppPercentileProfileCard
                      key={`${chart.chartId}-${appData.appName}`}
                      appData={appData}
                      currentLabel={currentLabel}
                      scaleMode={chart.config?.scaleMode || 'linear'}
                      compareMode={chart.config?.compareMode || 'overlay'}
                      slaP95Ms={run.sla.p95Ms}
                      rtSlaEnabled={rtSlaEnabled}
                      theme={theme}
                      customTitle={pcApps.length > 1 ? `${chart.title} — ${appData.appName}` : chart.title}
                      scopeBadge={chart.scopeLabel && chart.scopeLabel !== 'All Applications' ? chart.scopeLabel : undefined}
                      headerActions={idx === 0 ? renderAdminActions(false) : undefined}
                      footerContent={
                        idx === pcApps.length - 1 ? (
                          <ChartObservationPanel chart={chart} isAdmin={isAdmin} offlineMode={offlineMode} onUpdateObservation={onUpdateObservation} />
                        ) : undefined
                      }
                    />
                  ))}
                </div>
              );
            }

            if (chart.chartType === 'errors-over-time') {
              const erData = chart.data as DiagnosticErrorsOverTimePayload | undefined;
              const erApps: AppErrorsOverTimeData[] = erData?.apps || [];
              return (
                <div key={chart.chartId} className="space-y-2">
                  {renameBar}
                  {erApps.map((appData, idx) => (
                    <AppErrorsOverTimeCard
                      key={`${chart.chartId}-${appData.appName}`}
                      appData={appData}
                      currentLabel={currentLabel}
                      bucketSecs={chart.config?.bucketSecs ?? erData?.bucketSecs ?? 60}
                      xMode={chart.config?.xMode ?? erData?.xMode ?? 'elapsed'}
                      theme={theme}
                      customTitle={erApps.length > 1 ? `${chart.title} — ${appData.appName}` : chart.title}
                      scopeBadge={chart.scopeLabel && chart.scopeLabel !== 'All Applications' ? chart.scopeLabel : undefined}
                      headerActions={idx === 0 ? renderAdminActions(false) : undefined}
                      footerContent={
                        idx === erApps.length - 1 ? (
                          <ChartObservationPanel chart={chart} isAdmin={isAdmin} offlineMode={offlineMode} onUpdateObservation={onUpdateObservation} />
                        ) : undefined
                      }
                    />
                  ))}
                </div>
              );
            }

            if (chart.chartType === 'top-bottlenecks') {
              const tbData = chart.data as DiagnosticTopBottlenecksPayload | undefined;
              const tbApps: AppTopBottlenecksData[] = tbData?.apps || [];
              return (
                <div key={chart.chartId} className="space-y-2">
                  {renameBar}
                  {tbApps.map((appData, idx) => (
                    <AppTopBottlenecksCard
                      key={`${chart.chartId}-${appData.appName}`}
                      appData={appData}
                      currentLabel={currentLabel}
                      rankBy={chart.config?.rankBy ?? tbData?.rankBy ?? 'time-impact'}
                      theme={theme}
                      customTitle={tbApps.length > 1 ? `${chart.title} — ${appData.appName}` : chart.title}
                      scopeBadge={chart.scopeLabel && chart.scopeLabel !== 'All Applications' ? chart.scopeLabel : undefined}
                      headerActions={idx === 0 ? renderAdminActions(false) : undefined}
                      footerContent={
                        idx === tbApps.length - 1 ? (
                          <ChartObservationPanel chart={chart} isAdmin={isAdmin} offlineMode={offlineMode} onUpdateObservation={onUpdateObservation} />
                        ) : undefined
                      }
                    />
                  ))}
                </div>
              );
            }

            if (chart.chartType === 'network-payload') {
              const npData = chart.data as DiagnosticNetworkPayloadPayload | undefined;
              const npApps: AppNetworkPayloadData[] = npData?.apps || [];
              return (
                <div key={chart.chartId} className="space-y-2">
                  {renameBar}
                  {npApps.map((appData, idx) => (
                    <AppNetworkPayloadCard
                      key={`${chart.chartId}-${appData.appName}`}
                      appData={appData}
                      currentLabel={currentLabel}
                      bucketSecs={chart.config?.bucketSecs ?? npData?.bucketSecs ?? 60}
                      xMode={chart.config?.xMode ?? npData?.xMode ?? 'elapsed'}
                      netUnitMode={chart.config?.netUnitMode || 'kbps'}
                      netMark={chart.config?.netMark || 'area'}
                      theme={theme}
                      customTitle={npApps.length > 1 ? `${chart.title} — ${appData.appName}` : chart.title}
                      scopeBadge={chart.scopeLabel && chart.scopeLabel !== 'All Applications' ? chart.scopeLabel : undefined}
                      headerActions={idx === 0 ? renderAdminActions(false) : undefined}
                      footerContent={
                        idx === npApps.length - 1 ? (
                          <ChartObservationPanel chart={chart} isAdmin={isAdmin} offlineMode={offlineMode} onUpdateObservation={onUpdateObservation} />
                        ) : undefined
                      }
                    />
                  ))}
                </div>
              );
            }

            const histData = chart.data as DiagnosticHistogramPayload | undefined;
            const apps: AppHistogramData[] = histData?.apps || [];
            return (
              <div key={chart.chartId} className="space-y-2">
                {renameBar}
                {apps.map((appData, idx) => (
                  <AppHistogramCard
                    key={`${chart.chartId}-${appData.appName}`}
                    appData={appData}
                    currentLabel={currentLabel}
                    binMs={chart.config?.binMs ?? chart.data?.binMs ?? 250}
                    slaP95Ms={run.sla.p95Ms}
                    rtSlaEnabled={rtSlaEnabled}
                    layoutMode={chart.config?.layoutMode || 'side-by-side'}
                    yMode={chart.config?.yMode || 'count'}
                    legendBy={((chart.config?.legendBy ?? chart.data?.legendBy ?? 'testId') === 'status' ? 'testId' : (chart.config?.legendBy ?? chart.data?.legendBy ?? 'testId')) as LegendByMode}
                    theme={theme}
                    customTitle={
                      apps.length > 1 ? `${chart.title} — ${appData.appName}` : chart.title
                    }
                    scopeBadge={
                      chart.scopeLabel && chart.scopeLabel !== 'All Applications'
                        ? chart.scopeLabel
                        : undefined
                    }
                    headerActions={idx === 0 ? renderAdminActions(false) : undefined}
                    footerContent={
                      idx === apps.length - 1 ? (
                        <ChartObservationPanel
                          chart={chart}
                          isAdmin={isAdmin}
                          offlineMode={offlineMode}
                          onUpdateObservation={onUpdateObservation}
                        />
                      ) : undefined
                    }
                  />
                ))}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
