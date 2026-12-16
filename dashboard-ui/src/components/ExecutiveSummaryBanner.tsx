/**
 * Executive Summary & Assessment Banner (`dashboard-ui/src/components/ExecutiveSummaryBanner.tsx`)
 *
 * Displays the live 0ms deterministic summary by default and automatically loads any
 * Admin-persisted AI summary from DuckDB (`GET /api/ai-summary?scopeKey=...`) for both
 * Read-Only Viewers and Admins. Signed-in Admins can trigger/regenerate AI summaries via
 * Gemini or Planit Amplify (`POST /api/ai-summary`). Supports clean nested bullet rendering.
 */
import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  Gauge,
  Info,
  Loader2,
  MessageSquarePlus,
  Pencil,
  RefreshCw,
  Save,
  Send,
  Sparkles,
  Trash2,
  TrendingDown,
  TrendingUp,
  Wand2,
  X,
  XCircle,
} from 'lucide-react';
import { PerformanceTestRun } from '../types/performance';
import {
  computeFallbackApdex,
  fmtExecMs,
  fmtExecTps,
  synthesizeExecutiveSummary,
} from '../utils/executiveSummary';

export interface AiSummaryPayload {
  provider: string;
  model: string;
  paragraphs: string[];
  nextSteps: string[];
  updatedBy?: string;
  updatedAt?: string;
}

interface ExecutiveSummaryBannerProps {
  run: PerformanceTestRun;
  baselineRun: PerformanceTestRun | null;
  baselineRuns?: PerformanceTestRun[];
  selectedApp: string;
  scopeKey: string;
  isAdmin: boolean;
  onActiveAiChange?: (ai: AiSummaryPayload | null) => void;
  offlineMode?: boolean;
  initialAiSummary?: { scopeKey: string; payload: AiSummaryPayload | null } | null;
}

function renderBoldText(text: string): React.ReactNode {
  const parts = text.split(/(\*\*.*?\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return (
        <strong key={idx} className="font-semibold text-[#F9FAFB]">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return (
        <code key={idx} className="rounded bg-[#1F2937]/80 px-1 py-0.5 font-mono text-[11px] text-[#22D3EE]">
          {part.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

export const ExecutiveSummaryBanner: React.FC<ExecutiveSummaryBannerProps> = ({
  run,
  baselineRun,
  baselineRuns,
  selectedApp,
  scopeKey,
  isAdmin,
  onActiveAiChange,
  offlineMode = false,
  initialAiSummary,
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const [loadingAi, setLoadingAi] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [preferDeterministic, setPreferDeterministic] = useState(false);
  const [, setCacheTick] = useState(0);
  const aiCacheRef = useRef<Map<string, AiSummaryPayload>>(
    (() => {
      const m = new Map<string, AiSummaryPayload>();
      if (initialAiSummary?.scopeKey && initialAiSummary.payload) {
        m.set(initialAiSummary.scopeKey, initialAiSummary.payload);
      }
      return m;
    })()
  );

  // Admin-only direct manual edit & AI refinement state
  const [isEditing, setIsEditing] = useState(false);
  const [editNarrative, setEditNarrative] = useState('');
  const [editNextSteps, setEditNextSteps] = useState('');
  const [savingManual, setSavingManual] = useState(false);
  const [showRefine, setShowRefine] = useState(false);
  const [refineNotes, setRefineNotes] = useState('');

  const extraBaselines = (baselineRuns || []).filter((b) => !baselineRun || b.id !== baselineRun.id);
  const summary = synthesizeExecutiveSummary(run, baselineRun, selectedApp, extraBaselines);
  const baseApdex = baselineRun ? computeFallbackApdex(baselineRun) : null;
  const apdexDelta = baseApdex ? Number((summary.apdex.score - baseApdex.score).toFixed(2)) : null;

  // Load any Admin-persisted AI summary from DuckDB for this scope (read-only for both Viewers & Admins)
  useEffect(() => {
    let cancelled = false;
    setAiError(null);
    setPreferDeterministic(false);
    setIsEditing(false);
    setShowRefine(false);
    if (offlineMode) return;
    if (aiCacheRef.current.has(scopeKey)) return;

    async function loadSavedAi() {
      try {
        const resp = await fetch(`/api/ai-summary?scopeKey=${encodeURIComponent(scopeKey)}`);
        if (!resp.ok || cancelled) return;
        const data = await resp.json();
        if (!cancelled && data.ok && data.found && data.summary) {
          aiCacheRef.current.set(scopeKey, data.summary);
          setCacheTick((t) => t + 1);
        }
      } catch {
        // Silently stay on 0 ms deterministic summary
      }
    }
    loadSavedAi();
    return () => {
      cancelled = true;
    };
  }, [scopeKey]);

  const cachedAi = aiCacheRef.current.get(scopeKey) ?? null;
  const effectivePreferDeterministic = isAdmin && !offlineMode ? preferDeterministic : false;
  const activeAi = !effectivePreferDeterministic ? cachedAi : null;

  useEffect(() => {
    if (!isAdmin && preferDeterministic) {
      setPreferDeterministic(false);
    }
  }, [isAdmin, preferDeterministic]);

  const aiSlaMismatch = (() => {
    if (!activeAi || !activeAi.paragraphs || activeAi.paragraphs.length === 0) return null;
    const p1 = activeAi.paragraphs[0] || '';
    const m =
      p1.match(/\*\*(PASS(?:ED)?|FAIL(?:ED)?|INFO)\*\*/i) ||
      p1.match(/\b(PASS(?:ED)?|FAIL(?:ED)?|INFO)\s+SLA\b/i) ||
      p1.match(/\bSLA\s+(?:verdict|status)\s+(?:is\s+)?(PASS(?:ED)?|FAIL(?:ED)?|INFO)\b/i);
    if (!m) return null;
    const rawTok = m[1].toUpperCase();
    const aiStatus: 'PASS' | 'FAIL' | 'INFO' = rawTok.startsWith('PASS')
      ? 'PASS'
      : rawTok.startsWith('FAIL')
      ? 'FAIL'
      : 'INFO';
    if (aiStatus === summary.overallStatus) return null;
    return { aiStatus, liveStatus: summary.overallStatus };
  })();

  const handleClearSavedAi = async () => {
    if (!isAdmin || offlineMode) return;
    setAiError(null);
    try {
      const resp = await fetch(`/api/ai-summary?scopeKey=${encodeURIComponent(scopeKey)}`, {
        method: 'DELETE',
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      aiCacheRef.current.delete(scopeKey);
      setPreferDeterministic(false);
      setCacheTick((t) => t + 1);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'Failed to clear saved AI summary.');
    }
  };

  useEffect(() => {
    onActiveAiChange?.(activeAi);
  }, [activeAi, onActiveAiChange]);

  const handleGenerateAi = async (forceRegenerate = false, customNotes = '') => {
    if (!isAdmin) return;
    setAiError(null);
    setPreferDeterministic(false);
    const trimmedNotes = customNotes.trim();
    if (!forceRegenerate && !trimmedNotes && aiCacheRef.current.has(scopeKey)) {
      setCacheTick((t) => t + 1);
      return;
    }
    setLoadingAi(true);
    try {
      const rtMetric = (run.sla.rtMetric || 'p95').toUpperCase();
      const rtEnabled = run.sla.rtEnabled !== false;
      const errEnabled = run.sla.errorEnabled !== false;

      const baseScenMap = new Map<string, { p95: number; errorPct: number }>();
      if (baselineRun?.scenarios) {
        for (const bs of baselineRun.scenarios) {
          baseScenMap.set(`${bs.appName}|${bs.scenario}`, { p95: bs.p95, errorPct: bs.errorPct });
          if (!baseScenMap.has(bs.scenario)) {
            baseScenMap.set(bs.scenario, { p95: bs.p95, errorPct: bs.errorPct });
          }
        }
      }

      const baseEpMap = new Map<string, { p95: number; errorPct: number }>();
      if (baselineRun?.endpoints) {
        for (const bep of baselineRun.endpoints) {
          baseEpMap.set(`${bep.appName || ''}|${bep.scenario || ''}|${bep.endpoint}`, {
            p95: bep.p95,
            errorPct: bep.errorPct,
          });
          if (!baseEpMap.has(bep.endpoint)) {
            baseEpMap.set(bep.endpoint, { p95: bep.p95, errorPct: bep.errorPct });
          }
        }
      }

      const improvedLines: string[] = [];
      const stableLines: string[] = [];
      const regressedOrErrLines: string[] = [];
      const unmatchedLines: string[] = [];

      for (const s of run.scenarios || []) {
        const baseSc = baseScenMap.get(`${s.appName}|${s.scenario}`) ?? baseScenMap.get(s.scenario);
        const errBreached =
          (errEnabled && s.errorPct > run.sla.errorRatePct) ||
          (baseSc !== undefined && s.errorPct - baseSc.errorPct >= 0.5);
        const tpsStr = fmtExecTps(s.throughput, s.samples);
        const errTag =
          errEnabled && s.errorPct > run.sla.errorRatePct
            ? `${s.errorPct.toFixed(2)}% err [ERROR SLA BREACH > ${run.sla.errorRatePct}%]`
            : `${s.errorPct.toFixed(2)}% err`;

        if (baseSc && baseSc.p95 > 0) {
          const pct = ((s.p95 - baseSc.p95) / baseSc.p95) * 100;
          const sign = pct > 0 ? '+' : '';
          const line = `- ${s.scenario}: P95 ${fmtExecMs(s.p95)} ms vs ${fmtExecMs(baseSc.p95)} ms (${sign}${pct.toFixed(1)}%), ${tpsStr}, ${errTag}`;
          if (errBreached || pct >= 5) {
            regressedOrErrLines.push(line);
          } else if (pct <= -5) {
            improvedLines.push(line);
          } else {
            stableLines.push(line);
          }
        } else {
          const line = `- ${s.scenario}: P95 ${fmtExecMs(s.p95)} ms (no baseline match), ${tpsStr}, ${errTag}`;
          if (errBreached) {
            regressedOrErrLines.push(line);
          } else {
            unmatchedLines.push(line);
          }
        }
      }

      const journeySections: string[] = [];
      if (baselineRun) {
        if (improvedLines.length > 0) {
          journeySections.push(`IMPROVED JOURNEYS (<= -5% P95, clean errors) [${improvedLines.length}]:\n${improvedLines.join('\n')}`);
        }
        if (stableLines.length > 0) {
          journeySections.push(`BROADLY STABLE JOURNEYS (within +-5% P95, clean errors) [${stableLines.length}]:\n${stableLines.join('\n')}`);
        }
        if (regressedOrErrLines.length > 0) {
          journeySections.push(`REGRESSED OR ERROR-BREACHED JOURNEYS (>= +5% P95 or Error SLA breach) [${regressedOrErrLines.length}]:\n${regressedOrErrLines.join('\n')}`);
        }
        if (unmatchedLines.length > 0) {
          journeySections.push(`UNMATCHED JOURNEYS (no baseline equivalent — do NOT classify as Improved or Broadly Stable) [${unmatchedLines.length}]:\n${unmatchedLines.join('\n')}`);
        }
      } else if (unmatchedLines.length > 0 || regressedOrErrLines.length > 0) {
        journeySections.push(`STANDALONE JOURNEYS:\n${[...regressedOrErrLines, ...unmatchedLines].join('\n')}`);
      }
      const journeyBreakdown = journeySections.length > 0 ? journeySections.join('\n\n') : 'No scenario breakdown available.';

      // Full SLA breaches breakdown (latency + error SLA breaches with baseline delta)
      const slaBreachLines: string[] = [];
      let breachCount = 0;
      for (const ep of run.endpoints) {
        const p95B = ep.rtBreached !== undefined ? ep.rtBreached : rtEnabled && ep.p95 > ep.slaP95Ms;
        const errB =
          ep.errorBreached !== undefined
            ? ep.errorBreached
            : errEnabled && ep.errorPct > run.sla.errorRatePct;
        if (!p95B && !errB) continue;
        breachCount += 1;
        const baseEp =
          baseEpMap.get(`${ep.appName || ''}|${ep.scenario || ''}|${ep.endpoint}`) ??
          baseEpMap.get(ep.endpoint);
        const baseDeltaStr =
          baseEp && baseEp.p95 > 0
            ? `, ${ep.p95 - baseEp.p95 > 0 ? '+' : ''}${(((ep.p95 - baseEp.p95) / baseEp.p95) * 100).toFixed(1)}% vs baseline ${fmtExecMs(baseEp.p95)} ms`
            : '';
        const reasons: string[] = [];
        if (p95B) reasons.push(`${rtMetric} ${fmtExecMs(ep.p95)} ms > ${ep.slaP95Ms.toLocaleString()} ms SLA${baseDeltaStr}`);
        if (errB) reasons.push(`Error Rate ${ep.errorPct.toFixed(2)}% > ${run.sla.errorRatePct}% SLA`);
        slaBreachLines.push(`- ${ep.endpoint} (${ep.scenario || 'General'}): ${reasons.join(' | ')}`);
      }
      const slaBreachesBreakdown =
        slaBreachLines.length > 0 ? slaBreachLines.slice(0, 12).join('\n') : '0 SLA breaches.';

      // Notable transaction-level movers vs baseline (filters out tiny sub-15-sample fast noise)
      const transactionHighlights = (() => {
        if (!baselineRun) return 'Standalone run (no baseline transaction deltas).';
        const txDeltas: { ep: string; scen: string; cur: number; base: number; pct: number; samples: number }[] = [];
        for (const ep of run.endpoints) {
          if (ep.samples < 15 && ep.p95 < 500) continue;
          const baseEp =
            baseEpMap.get(`${ep.appName || ''}|${ep.scenario || ''}|${ep.endpoint}`) ??
            baseEpMap.get(ep.endpoint);
          if (!baseEp || baseEp.p95 <= 0) continue;
          const pct = ((ep.p95 - baseEp.p95) / baseEp.p95) * 100;
          if (Math.abs(pct) >= 10) {
            txDeltas.push({
              ep: ep.endpoint,
              scen: ep.scenario || 'General',
              cur: ep.p95,
              base: baseEp.p95,
              pct,
              samples: ep.samples,
            });
          }
        }
        const topReg = [...txDeltas].filter((t) => t.pct >= 10).sort((a, b) => b.pct - a.pct).slice(0, 4);
        const topImp = [...txDeltas].filter((t) => t.pct <= -10).sort((a, b) => a.pct - b.pct).slice(0, 4);
        const lines: string[] = [];
        for (const t of topReg) {
          lines.push(
            `- Regressed Tx: ${t.ep} (${t.scen}): P95 ${fmtExecMs(t.cur)} ms vs ${fmtExecMs(t.base)} ms (+${t.pct.toFixed(1)}%, ${t.samples.toLocaleString()} samples)`
          );
        }
        for (const t of topImp) {
          lines.push(
            `- Improved Tx: ${t.ep} (${t.scen}): P95 ${fmtExecMs(t.cur)} ms vs ${fmtExecMs(t.base)} ms (${t.pct.toFixed(1)}%, ${t.samples.toLocaleString()} samples)`
          );
        }
        return lines.length > 0 ? lines.join('\n') : 'No transaction P95 shifts >= 10%.';
      })();

      const errorBreakdown =
        run.errorDetails && run.errorDetails.length > 0
          ? run.errorDetails
              .slice(0, 10)
              .map(
                (d) => {
                  const cleanEp = String(d.endpoint || '').replace(/\s*\(\s*\)\s*$/g, '').trim();
                  const scenPart = d.scenario ? ` (${d.scenario})` : '';
                  return `- ${cleanEp}${scenPart}: HTTP ${d.responseCode} — ${d.failureMessage || d.responseMessage} (${d.count} occurrences)`;
                }
              )
              .join('\n')
          : run.httpErrors.length > 0
          ? run.httpErrors
              .slice(0, 6)
              .map((e) => `- HTTP ${e.code} (${e.label}): ${e.count} errors (${e.percentage}%)`)
              .join('\n')
          : '0 errors recorded.';

      const appNames =
        run.apps && run.apps.length > 0 ? run.apps.map((a) => a.appName).join(', ') : run.name;
      const cleanBaseId = baselineRun ? baselineRun.id.replace(/^vault-[a-z0-9_]+-/i, '') : 'N/A';
      const baseDeltaPct =
        baselineRun && baselineRun.summary.p95ResponseTimeMs > 0
          ? ((run.summary.p95ResponseTimeMs - baselineRun.summary.p95ResponseTimeMs) /
              baselineRun.summary.p95ResponseTimeMs) *
            100
          : null;
      const baselineComp = (() => {
        if (!baselineRun || baseDeltaPct === null) return 'standalone single-run, no baseline';
        const allBases = [baselineRun, ...extraBaselines.filter((b) => b.summary.p95ResponseTimeMs > 0)];
        if (allBases.length > 1) {
          return allBases
            .map((b) => {
              const bId = b.id.replace(/^vault-[a-z0-9_]+-/i, '');
              const pct = ((run.summary.p95ResponseTimeMs - b.summary.p95ResponseTimeMs) / b.summary.p95ResponseTimeMs) * 100;
              return `${pct > 0 ? '+' : ''}${pct.toFixed(1)}% vs #${bId} (${fmtExecMs(b.summary.p95ResponseTimeMs)} ms, ${b.summary.avgThroughputRps.toFixed(2)} TPS, ${b.summary.errorRatePct.toFixed(2)}% err)`;
            })
            .join('; ');
        }
        return `${baseDeltaPct > 0 ? '+' : ''}${baseDeltaPct.toFixed(1)}% vs baseline #${cleanBaseId} at ${fmtExecMs(baselineRun.summary.p95ResponseTimeMs)} ms`;
      })();
      const runDate = run.startedAt ? run.startedAt.slice(0, 10) : new Date().toISOString().slice(0, 10);
      const flowTheme =
        run.scenarios && run.scenarios.length > 0
          ? run.scenarios
              .slice(0, 6)
              .map((s) => s.scenario)
              .join(', ')
          : selectedApp;

      const resp = await fetch('/api/ai-summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scopeKey,
          runId: run.id,
          baselineRunId: cleanBaseId,
          runName: run.name,
          appNames,
          env: run.environment,
          testType: run.name.replace(/^\[Vault\]\s*/i, '').replace(/\s*#\S+$/, ''),
          runDate,
          durationDesc: summary.loadPhases.durationDesc,
          rampUp: summary.loadPhases.rampUpMinutes > 0 ? `${summary.loadPhases.rampUpMinutes} min` : '',
          steadyState: summary.loadPhases.sustainedMinutes > 0 ? `${summary.loadPhases.sustainedMinutes} min` : '',
          rampDown: summary.loadPhases.rampDownMinutes > 0 ? `${summary.loadPhases.rampDownMinutes} min` : '',
          scopeLabel: selectedApp,
          durationMinutes: run.durationMinutes,
          peakVUs: run.summary.peakVUs,
          totalRequests: run.summary.totalRequests,
          avgThroughputRps: run.summary.avgThroughputRps,
          p95ResponseTimeMs: run.summary.p95ResponseTimeMs,
          errorRatePct: run.summary.errorRatePct,
          rtMetric,
          breachCount,
          baselineComp,
          flowTheme,
          apdexScore: summary.apdex.score,
          apdexRating: summary.apdex.rating,
          overallStatus: summary.overallStatus,
          slowestEndpoint: summary.slowestEndpoint,
          baselineName: baselineRun?.name || null,
          baselineP95Ms: baselineRun?.summary.p95ResponseTimeMs ?? null,
          baselineTps: baselineRun?.summary.avgThroughputRps ?? null,
          baselineErrorPct: baselineRun?.summary.errorRatePct ?? null,
          journeyBreakdown,
          slaBreachesBreakdown,
          transactionHighlights,
          errorBreakdown,
          ...(trimmedNotes
            ? {
                customNotes: trimmedNotes,
                existingParagraphs: activeAi ? activeAi.paragraphs : summary.paragraphs,
                existingNextSteps: activeAi ? activeAi.nextSteps : summary.nextSteps,
              }
            : {}),
        }),
      });
      const data = await resp.json();
      if (data.ok && Array.isArray(data.paragraphs) && data.paragraphs.length > 0) {
        aiCacheRef.current.set(scopeKey, {
          provider: data.provider || 'AI',
          model: data.model || '',
          paragraphs: data.paragraphs,
          nextSteps: Array.isArray(data.nextSteps) && data.nextSteps.length > 0
            ? data.nextSteps
            : summary.nextSteps,
          updatedBy: data.updatedBy,
          updatedAt: data.updatedAt,
        });
        setCacheTick((t) => t + 1);
        if (trimmedNotes) {
          setRefineNotes('');
          setShowRefine(false);
        }
      } else {
        setAiError(data.reason || data.error || 'AI summary unavailable — showing Rule-based summary.');
      }
    } catch {
      setAiError('Could not reach /api/ai-summary — showing Rule-based summary.');
    } finally {
      setLoadingAi(false);
    }
  };

  const handleStartEdit = () => {
    if (!isAdmin) return;
    setAiError(null);
    setCollapsed(false);
    setShowRefine(false);
    setEditNarrative((activeAi ? activeAi.paragraphs : summary.paragraphs).join('\n'));
    setEditNextSteps((activeAi ? activeAi.nextSteps : summary.nextSteps).join('\n'));
    setIsEditing(true);
  };

  const handleSaveManual = async () => {
    if (!isAdmin || savingManual) return;
    const paragraphs = editNarrative
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+$/, ''))
      .filter((l) => l.trim().length > 0);
    const nextSteps = editNextSteps
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^([-*•]|\d+[.)])\s+/, '').trim())
      .filter(Boolean);
    if (paragraphs.length === 0) {
      setAiError('Executive Summary cannot be empty.');
      return;
    }
    setSavingManual(true);
    setAiError(null);
    try {
      const cleanBaseId = baselineRun ? baselineRun.id.replace(/^vault-[a-z0-9_]+-/i, '') : 'N/A';
      const resp = await fetch('/api/ai-summary', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scopeKey,
          runId: run.id,
          baselineRunId: cleanBaseId,
          provider: activeAi?.provider || 'Manual',
          model: activeAi?.model || 'manual-edit',
          paragraphs,
          nextSteps: nextSteps.length > 0 ? nextSteps : summary.nextSteps,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        setAiError(data.error || 'Could not save summary edits.');
        return;
      }
      aiCacheRef.current.set(scopeKey, {
        provider: data.provider || 'Manual',
        model: data.model || 'manual-edit',
        paragraphs: data.paragraphs,
        nextSteps: data.nextSteps,
        updatedBy: data.updatedBy,
        updatedAt: data.updatedAt,
      });
      setPreferDeterministic(false);
      setIsEditing(false);
      setCacheTick((t) => t + 1);
    } catch {
      setAiError('Network error while saving Executive Summary edits.');
    } finally {
      setSavingManual(false);
    }
  };

  const apdexBadgeClass =
    summary.apdex.score >= 0.94
      ? 'border-[#10B981]/40 bg-[#10B981]/15 text-[#10B981]'
      : summary.apdex.score >= 0.85
      ? 'border-[#06B6D4]/40 bg-[#06B6D4]/15 text-[#22D3EE]'
      : summary.apdex.score >= 0.7
      ? 'border-[#F59E0B]/40 bg-[#F59E0B]/15 text-[#F59E0B]'
      : 'border-[#EF4444]/40 bg-[#EF4444]/15 text-[#EF4444]';

  const displayParagraphs = activeAi ? activeAi.paragraphs : summary.paragraphs;
  const displayNextSteps = activeAi ? activeAi.nextSteps : summary.nextSteps;

  // Compact Run Highlights & SLA Snapshot for the balanced right column
  const rtMetricLabel = (run.sla.rtMetric || 'p95').toUpperCase();
  const rtSlaEnabled = run.sla.rtEnabled !== false;
  const errSlaEnabled = run.sla.errorEnabled !== false;
  const snapshotBaseEpMap = new Map<string, number>();
  if (baselineRun?.endpoints) {
    for (const bep of baselineRun.endpoints) {
      snapshotBaseEpMap.set(`${bep.appName || ''}|${bep.scenario || ''}|${bep.endpoint}`, bep.p95);
      if (!snapshotBaseEpMap.has(bep.endpoint)) snapshotBaseEpMap.set(bep.endpoint, bep.p95);
    }
  }
  const slowestBaseP95 = summary.slowestEndpoint
    ? snapshotBaseEpMap.get(summary.slowestEndpoint.name)
    : undefined;
  const slowestDeltaPct =
    summary.slowestEndpoint && slowestBaseP95 && slowestBaseP95 > 0
      ? ((summary.slowestEndpoint.p95 - slowestBaseP95) / slowestBaseP95) * 100
      : null;

  let topRegression: { name: string; p95: number; pct: number } | null = null;
  let topImprovement: { name: string; p95: number; pct: number } | null = null;
  if (baselineRun) {
    for (const ep of run.endpoints) {
      if (ep.samples < 15 && ep.p95 < 500) continue;
      const baseP95 =
        snapshotBaseEpMap.get(`${ep.appName || ''}|${ep.scenario || ''}|${ep.endpoint}`) ??
        snapshotBaseEpMap.get(ep.endpoint);
      if (!baseP95 || baseP95 <= 0) continue;
      const pct = ((ep.p95 - baseP95) / baseP95) * 100;
      if (pct >= 5 && (!topRegression || pct > topRegression.pct)) {
        topRegression = { name: ep.endpoint, p95: ep.p95, pct };
      }
      if (pct <= -5 && (!topImprovement || pct < topImprovement.pct)) {
        topImprovement = { name: ep.endpoint, p95: ep.p95, pct };
      }
    }
  }

  return (
    <section
      className={`rounded-lg border bg-[#111827] transition-colors ${
        summary.overallStatus === 'FAIL'
          ? 'border-[#EF4444]/45 border-l-4 border-l-[#EF4444]'
          : summary.overallStatus === 'PASS'
          ? 'border-[#1F2937] border-l-4 border-l-[#10B981]'
          : 'border-[#1F2937] border-l-4 border-l-[#06B6D4]'
      }`}
    >
      {/* Header Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 border-b border-[#1F2937]">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[#F9FAFB]">
            <Sparkles className="h-3.5 w-3.5 text-[#06B6D4]" />
            Executive Summary &amp; Assessment
          </span>

          {summary.overallStatus === 'PASS' && (
            <span className="inline-flex items-center gap-1 rounded-full border border-[#10B981]/40 bg-[#10B981]/15 px-2 py-0.5 text-[10px] font-semibold uppercase text-[#10B981] metric-num">
              <CheckCircle2 className="h-3 w-3" />
              SLA PASS
            </span>
          )}
          {summary.overallStatus === 'FAIL' && (
            <span className="inline-flex items-center gap-1 rounded-full border border-[#EF4444]/40 bg-[#EF4444]/15 px-2 py-0.5 text-[10px] font-semibold uppercase text-[#EF4444] metric-num">
              <XCircle className="h-3 w-3" />
              SLA FAIL
            </span>
          )}
          {summary.overallStatus === 'INFO' && (
            <span className="relative inline-flex items-center group">
              <span
                className="inline-flex cursor-help items-center justify-center rounded-full border border-[#06B6D4]/40 bg-[#06B6D4]/15 p-1 text-[#22D3EE]"
                aria-label="Informational"
              >
                <Info className="h-3 w-3" />
              </span>
              <span className="pointer-events-none invisible absolute left-0 top-full z-50 mt-2 w-60 rounded-lg border border-[#374151] bg-[#111827] p-2.5 text-[11px] font-normal leading-relaxed text-[#D1D5DB] opacity-0 shadow-2xl transition-all duration-150 group-hover:visible group-hover:opacity-100">
                <span className="block font-semibold text-[#F9FAFB] mb-0.5">Informational Report</span>
                Overall Pass/Fail SLA verdict banners are disabled for this workspace. Metrics are shown for trend and bottleneck review.
              </span>
            </span>
          )}

          {/* Compact Apdex Pill with Styled Hover Popover */}
          <span className="relative inline-flex items-center group">
            <span
              className={`inline-flex cursor-help items-center gap-1.5 rounded border px-2 py-0.5 text-[10px] font-semibold metric-num ${apdexBadgeClass}`}
            >
              Apdex {summary.apdex.score.toFixed(2)} ({summary.apdex.rating})
              {apdexDelta !== null && apdexDelta !== 0 && (
                <span className="opacity-85">
                  {apdexDelta > 0 ? `+${apdexDelta.toFixed(2)}` : apdexDelta.toFixed(2)}
                </span>
              )}
            </span>
            <div className="pointer-events-none invisible absolute left-0 top-full z-50 mt-2 w-80 rounded-lg border border-[#374151] bg-[#111827] p-3 text-left shadow-2xl opacity-0 transition-all duration-150 group-hover:visible group-hover:opacity-100">
              <div className="flex items-center justify-between gap-2 border-b border-[#1F2937] pb-1.5 mb-2">
                <span className="text-[11px] font-semibold text-[#F9FAFB]">
                  Apdex · User Satisfaction Score
                </span>
                <span className={`metric-num rounded border px-1.5 py-0.5 text-[10px] font-semibold ${apdexBadgeClass}`}>
                  {summary.apdex.score.toFixed(2)} · {summary.apdex.rating}
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-[#D1D5DB]">
                A simple <strong className="text-[#F9FAFB]">0 to 1</strong> score showing how happy users are with response times. Closer to <strong className="text-[#F9FAFB]">1.00</strong> means fast, smooth experiences; lower scores mean noticeable delays or errors.
              </p>
              <div className="mt-2.5 grid grid-cols-2 gap-1.5 rounded-md border border-[#1F2937] bg-[#0B0F19]/60 p-2 text-[10px]">
                <div className="flex items-center gap-1.5 text-[#D1D5DB]">
                  <span className="h-2 w-2 rounded-full bg-[#10B981]" />
                  <span><strong className="metric-num text-[#F9FAFB]">0.94–1.00</strong> Excellent</span>
                </div>
                <div className="flex items-center gap-1.5 text-[#D1D5DB]">
                  <span className="h-2 w-2 rounded-full bg-[#06B6D4]" />
                  <span><strong className="metric-num text-[#F9FAFB]">0.85–0.93</strong> Good</span>
                </div>
                <div className="flex items-center gap-1.5 text-[#D1D5DB]">
                  <span className="h-2 w-2 rounded-full bg-[#F59E0B]" />
                  <span><strong className="metric-num text-[#F9FAFB]">0.70–0.84</strong> Fair</span>
                </div>
                <div className="flex items-center gap-1.5 text-[#D1D5DB]">
                  <span className="h-2 w-2 rounded-full bg-[#EF4444]" />
                  <span><strong className="metric-num text-[#F9FAFB]">&lt; 0.70</strong> Poor</span>
                </div>
              </div>
              <div className="mt-2 border-t border-[#1F2937] pt-1.5 font-mono text-[9.5px] text-[#9CA3AF]">
                Formula: (Satisfied + 0.5 × Tolerating) / Total · Target T = {run.sla.p95Ms.toLocaleString()} ms
              </div>
            </div>
          </span>

          {isAdmin && activeAi && (
            <span
              className="inline-flex items-center gap-1 rounded border border-[#6366F1]/40 bg-[#6366F1]/15 px-2 py-0.5 text-[10px] font-semibold text-[#A5B4FC]"
              title={
                activeAi.updatedBy
                  ? `Saved by ${activeAi.updatedBy}${activeAi.updatedAt ? ` · ${activeAi.updatedAt.slice(0, 16).replace('T', ' ')}` : ''}`
                  : undefined
              }
            >
              {/^Manual/i.test(activeAi.provider) ? '✎' : '✨'} {activeAi.provider}
            </span>
          )}
        </div>

        <div className="no-print flex flex-wrap items-center gap-1.5">
          {isAdmin && isEditing ? (
            <>
              <button
                type="button"
                onClick={handleSaveManual}
                disabled={savingManual}
                className="inline-flex items-center gap-1 rounded border border-[#10B981]/50 bg-[#10B981]/20 px-2.5 py-0.5 text-[10.5px] font-semibold text-[#34D399] hover:bg-[#10B981]/30 disabled:opacity-50 transition-colors"
              >
                {savingManual ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                Save Changes
              </button>
              <button
                type="button"
                onClick={() => setIsEditing(false)}
                disabled={savingManual}
                className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB] transition-colors"
              >
                <X className="h-3 w-3" />
                Cancel
              </button>
            </>
          ) : (
            <>
              {isAdmin && (
                <>
                  <button
                    type="button"
                    onClick={handleStartEdit}
                    disabled={loadingAi}
                    className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10.5px] font-medium text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE] disabled:opacity-50 transition-colors"
                    title="Manually edit Executive Summary and Next Steps and save to DuckDB"
                  >
                    <Pencil className="h-3 w-3" />
                    Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCollapsed(false);
                      setShowRefine((v) => !v);
                    }}
                    disabled={loadingAi}
                    className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
                      showRefine
                        ? 'border-[#06B6D4]/50 bg-[#06B6D4]/15 text-[#22D3EE]'
                        : 'border-[#1F2937] bg-[#0B0F19] text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]'
                    }`}
                    title="Add custom notes or instructions for AI to weave into the summary & Next Steps"
                  >
                    <MessageSquarePlus className="h-3 w-3" />
                    Refine
                  </button>
                </>
              )}

              {activeAi ? (
                <>
                  {isAdmin && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleGenerateAi(true)}
                        disabled={loadingAi}
                        className="inline-flex items-center gap-1 rounded border border-[#6366F1]/40 bg-[#6366F1]/15 px-2 py-0.5 text-[10.5px] font-semibold text-[#A5B4FC] hover:bg-[#6366F1]/25 disabled:opacity-60 transition-colors"
                        title="Regenerate and save a fresh AI summary to DuckDB"
                      >
                        {loadingAi ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                        Regenerate
                      </button>
                      <button
                        type="button"
                        onClick={handleClearSavedAi}
                        disabled={loadingAi}
                        className="inline-flex items-center gap-1 rounded border border-[#EF4444]/35 bg-[#EF4444]/10 px-2 py-0.5 text-[10.5px] font-medium text-[#FCA5A5] hover:bg-[#EF4444]/20 disabled:opacity-60 transition-colors"
                        title="Delete saved AI summary from DuckDB and revert all viewers to live Rule-Based"
                      >
                        <Trash2 className="h-3 w-3" />
                        Clear Saved AI
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreferDeterministic(true)}
                        className="inline-flex items-center gap-1 rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10.5px] font-medium text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB] transition-colors"
                      >
                        Use Rule-based
                      </button>
                    </>
                  )}
                </>
              ) : cachedAi && isAdmin ? (
                <button
                  type="button"
                  onClick={() => setPreferDeterministic(false)}
                  className="inline-flex items-center gap-1 rounded border border-[#6366F1]/40 bg-[#6366F1]/15 px-2 py-0.5 text-[10.5px] font-semibold text-[#A5B4FC] hover:bg-[#6366F1]/25 transition-colors"
                >
                  <Sparkles className="h-3 w-3" />
                  Show Saved
                </button>
              ) : isAdmin ? (
                <button
                  type="button"
                  onClick={() => handleGenerateAi(false)}
                  disabled={loadingAi}
                  className="inline-flex items-center gap-1 rounded border border-[#6366F1]/40 bg-[#6366F1]/15 px-2 py-0.5 text-[10.5px] font-semibold text-[#A5B4FC] hover:bg-[#6366F1]/25 disabled:opacity-60 transition-colors"
                  title="Generate and persist an AI executive summary for this scope (Admin only)"
                >
                  {loadingAi ? (
                    <>
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Generating...
                    </>
                  ) : (
                    <>
                      <Wand2 className="h-3 w-3" />
                      AI Summary
                    </>
                  )}
                </button>
              ) : null}
            </>
          )}

          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-[#9CA3AF] hover:bg-[#1F2937] hover:text-[#F9FAFB] transition-colors"
          >
            {collapsed ? (
              <>
                Expand <ChevronDown className="h-3.5 w-3.5" />
              </>
            ) : (
              <>
                Collapse <ChevronUp className="h-3.5 w-3.5" />
              </>
            )}
          </button>
        </div>
      </div>

      {/* Collapsible Admin AI Refine / Additional Context Bar */}
      {!collapsed && isAdmin && showRefine && !isEditing && (
        <div className="no-print border-b border-[#1F2937] bg-[#0B0F19]/80 px-3.5 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={refineNotes}
              onChange={(e) => setRefineNotes(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && refineNotes.trim() && !loadingAi) {
                  e.preventDefault();
                  handleGenerateAi(true, refineNotes);
                }
              }}
              placeholder='Add context or instructions for AI (e.g., "Mention CPU peaked at 56% on EXTWEBPROD02 and memory stayed flat at 40–46%")'
              className="min-w-[260px] flex-1 rounded-md border border-[#1F2937] bg-[#111827] px-3 py-1.5 text-xs text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-[#06B6D4] focus:outline-none"
            />
            <button
              type="button"
              onClick={() => handleGenerateAi(true, refineNotes)}
              disabled={loadingAi || !refineNotes.trim()}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#06B6D4]/50 bg-[#06B6D4]/20 px-3 py-1.5 text-xs font-semibold text-[#22D3EE] hover:bg-[#06B6D4]/30 disabled:opacity-45 transition-colors"
            >
              {loadingAi ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              {loadingAi ? 'Refining...' : 'Apply with AI'}
            </button>
          </div>
        </div>
      )}

      {/* Body */}
      {!collapsed && (
        <div className="grid grid-cols-1 gap-3 p-3.5 lg:grid-cols-12">
          {/* Narrative + Apdex Bar */}
          <div className="space-y-2.5 lg:col-span-7">
            {isAdmin && !offlineMode && activeAi && aiSlaMismatch && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-2.5 py-1.5 text-[11px] text-[#FCD34D]">
                <span className="flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[#F59E0B]" />
                  Saved AI summary reflects <strong>{aiSlaMismatch.aiStatus}</strong>, while live SLA rules evaluate to{' '}
                  <strong>{aiSlaMismatch.liveStatus}</strong>.
                </span>
                <span className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleGenerateAi(true)}
                    disabled={loadingAi}
                    className="rounded border border-[#F59E0B]/50 bg-[#F59E0B]/20 px-2 py-0.5 text-[10.5px] font-semibold text-[#FDE68A] hover:bg-[#F59E0B]/30 disabled:opacity-50"
                  >
                    {loadingAi ? 'Regenerating...' : 'Regenerate AI'}
                  </button>
                  <button
                    type="button"
                    onClick={handleClearSavedAi}
                    disabled={loadingAi}
                    className="rounded border border-[#1F2937] bg-[#0B0F19] px-2 py-0.5 text-[10.5px] font-medium text-[#D1D5DB] hover:border-[#06B6D4]/50 hover:text-[#22D3EE]"
                  >
                    Use Live Rule-Based
                  </button>
                </span>
              </div>
            )}
            {aiError && (
              <div className="rounded border border-[#F59E0B]/35 bg-[#F59E0B]/10 px-2.5 py-1.5 text-[11px] text-[#FBBF24]">
                {aiError}
              </div>
            )}
            {isEditing ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[10.5px] text-[#9CA3AF]">
                  <span className="font-semibold uppercase tracking-wider text-[#22D3EE]">
                    Editing Executive Summary
                  </span>
                  <span>
                    Supports <code className="text-[#D1D5DB]">**bold**</code>,{' '}
                    <code className="text-[#D1D5DB]">- bullet</code>, and 2-space{' '}
                    <code className="text-[#D1D5DB]">  - sub-bullet</code>
                  </span>
                </div>
                <textarea
                  value={editNarrative}
                  onChange={(e) => setEditNarrative(e.target.value)}
                  rows={14}
                  className="metric-num w-full rounded-md border border-[#06B6D4]/50 bg-[#0B0F19] p-2.5 text-xs leading-relaxed text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              </div>
            ) : (() => {
              interface BulletItem {
                text: string;
                children: string[];
                wasSub?: boolean;
              }
              const blocks: React.ReactNode[] = [];
              let bullets: BulletItem[] = [];
              const flushBullets = (keyPrefix: string) => {
                if (bullets.length === 0) return;
                blocks.push(
                  <ul
                    key={keyPrefix}
                    className="list-disc space-y-1.5 pl-5 text-xs leading-relaxed text-[#D1D5DB]"
                  >
                    {bullets.map((b, bi) => (
                      <li key={bi}>
                        {renderBoldText(b.text)}
                        {b.children.length > 0 && (
                          <ul className="mt-1 list-[circle] space-y-0.5 pl-5 text-[11.5px] text-[#9CA3AF]">
                            {b.children.map((c, ci) => (
                              <li key={ci}>{renderBoldText(c)}</li>
                            ))}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ul>
                );
                bullets = [];
              };
              displayParagraphs.forEach((p, idx) => {
                if (/^\s{2,}[-*•]\s+/.test(p)) {
                  const subText = p.replace(/^\s+[-*•]\s+/, '').trim();
                  const parent = bullets.length > 0 ? bullets[bullets.length - 1] : null;
                  // Only nest inside a true top-level bullet (`!parent.wasSub`) so when an LLM
                  // outputs a plain heading (`Improved:`) followed by indented items, all items
                  // stay at the same sibling level instead of nesting under the first item.
                  if (parent && !parent.wasSub) {
                    parent.children.push(subText);
                  } else {
                    bullets.push({ text: subText, children: [], wasSub: true });
                  }
                } else if (/^[-*•]\s+/.test(p)) {
                  bullets.push({ text: p.replace(/^[-*•]\s+/, '').trim(), children: [], wasSub: false });
                } else {
                  flushBullets(`bl-${idx}`);
                  blocks.push(
                    <p key={`p-${idx}`} className="text-xs leading-relaxed text-[#D1D5DB]">
                      {renderBoldText(p)}
                    </p>
                  );
                }
              });
              flushBullets('bl-end');
              return blocks;
            })()}
          </div>

          {/* Right Column: Balanced Stack (Next Steps + Run Highlights & SLA Snapshot + Apdex) */}
          <div className="flex flex-col gap-3 lg:col-span-5">
            {/* Card 1: Next Steps */}
            <div className="rounded-md border border-[#1F2937] bg-[#0B0F19]/70 p-3">
              <div className="mb-2 flex items-center justify-between gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#F9FAFB]">
                <span className="inline-flex items-center gap-1.5">
                  <ClipboardList className="h-3.5 w-3.5 text-[#06B6D4]" />
                  Next Steps
                </span>
                {isEditing && (
                  <span className="text-[10px] font-normal normal-case text-[#9CA3AF]">
                    One step per line
                  </span>
                )}
              </div>
              {isEditing ? (
                <textarea
                  value={editNextSteps}
                  onChange={(e) => setEditNextSteps(e.target.value)}
                  rows={6}
                  className="metric-num w-full rounded-md border border-[#06B6D4]/50 bg-[#0B0F19] p-2 text-xs leading-snug text-[#F9FAFB] focus:border-[#06B6D4] focus:outline-none"
                />
              ) : (
                <ul className="space-y-1.5 pl-4 text-xs leading-snug text-[#D1D5DB] list-disc">
                  {displayNextSteps.map((step, i) => (
                    <li key={i}>{renderBoldText(step)}</li>
                  ))}
                </ul>
              )}
            </div>

            {/* Card 2: Run Highlights & SLA Snapshot */}
            <div className="rounded-md border border-[#1F2937] bg-[#0B0F19]/70 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#F9FAFB]">
                  <Activity className="h-3.5 w-3.5 text-[#06B6D4]" />
                  Run Highlights &amp; SLA Snapshot
                </span>
                <span className="metric-num text-[10px] text-[#9CA3AF]">
                  {summary.breachedEndpointsCount}{' '}
                  {summary.breachedEndpointsCount === 1 ? 'breach' : 'breaches'}
                </span>
              </div>

              <div className="space-y-1.5 text-[11px]">
                {summary.slowestEndpoint && (
                  <div className="flex items-center justify-between gap-2 rounded border border-[#1F2937]/80 bg-[#111827]/70 px-2.5 py-1.5">
                    <div className="min-w-0">
                      <div className="text-[9.5px] uppercase tracking-wider text-[#9CA3AF]">
                        Slowest Outlier ({rtMetricLabel})
                      </div>
                      <div
                        className="metric-num truncate font-medium text-[#F9FAFB]"
                        title={summary.slowestEndpoint.name}
                      >
                        {summary.slowestEndpoint.name}
                      </div>
                    </div>
                    <div className="shrink-0 text-right metric-num">
                      <div className="font-semibold text-[#F59E0B]">
                        {fmtExecMs(summary.slowestEndpoint.p95)} ms
                      </div>
                      <div className="text-[10px] text-[#9CA3AF]">
                        vs {summary.slowestEndpoint.sla.toLocaleString()} ms
                        {slowestDeltaPct !== null && (
                          <span
                            className={`ml-1 font-semibold ${
                              slowestDeltaPct <= -5
                                ? 'text-[#10B981]'
                                : slowestDeltaPct >= 5
                                ? 'text-[#EF4444]'
                                : 'text-[#9CA3AF]'
                            }`}
                          >
                            ({slowestDeltaPct > 0 ? '+' : ''}
                            {slowestDeltaPct.toFixed(1)}%)
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {baselineRun && (topRegression || topImprovement) ? (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    <div className="rounded border border-[#1F2937]/80 bg-[#111827]/70 px-2.5 py-1.5 min-w-0">
                      <div className="flex items-center gap-1 text-[9.5px] uppercase tracking-wider text-[#9CA3AF]">
                        <TrendingUp className="h-3 w-3 text-[#EF4444]" />
                        Top Regression
                      </div>
                      {topRegression ? (
                        <>
                          <div
                            className="metric-num truncate text-[11px] font-medium text-[#F9FAFB]"
                            title={topRegression.name}
                          >
                            {topRegression.name}
                          </div>
                          <div className="metric-num text-[10.5px] font-semibold text-[#EF4444]">
                            {fmtExecMs(topRegression.p95)} ms (+{topRegression.pct.toFixed(1)}%)
                          </div>
                        </>
                      ) : (
                        <div className="text-[10.5px] text-[#10B981]">None ≥ +5%</div>
                      )}
                    </div>
                    <div className="rounded border border-[#1F2937]/80 bg-[#111827]/70 px-2.5 py-1.5 min-w-0">
                      <div className="flex items-center gap-1 text-[9.5px] uppercase tracking-wider text-[#9CA3AF]">
                        <TrendingDown className="h-3 w-3 text-[#10B981]" />
                        Top Improvement
                      </div>
                      {topImprovement ? (
                        <>
                          <div
                            className="metric-num truncate text-[11px] font-medium text-[#F9FAFB]"
                            title={topImprovement.name}
                          >
                            {topImprovement.name}
                          </div>
                          <div className="metric-num text-[10.5px] font-semibold text-[#10B981]">
                            {fmtExecMs(topImprovement.p95)} ms ({topImprovement.pct.toFixed(1)}%)
                          </div>
                        </>
                      ) : (
                        <div className="text-[10.5px] text-[#9CA3AF]">None ≤ -5%</div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-3 gap-1.5 text-center">
                    <div className="rounded border border-[#1F2937]/80 bg-[#111827]/70 px-2 py-1.5">
                      <div className="text-[9.5px] uppercase text-[#9CA3AF]">Peak VUs</div>
                      <div className="metric-num font-semibold text-[#F9FAFB]">
                        {run.summary.peakVUs.toLocaleString()}
                      </div>
                    </div>
                    <div className="rounded border border-[#1F2937]/80 bg-[#111827]/70 px-2 py-1.5">
                      <div className="text-[9.5px] uppercase text-[#9CA3AF]">Requests</div>
                      <div className="metric-num font-semibold text-[#F9FAFB]">
                        {run.summary.totalRequests.toLocaleString()}
                      </div>
                    </div>
                    <div
                      className="rounded border border-[#1F2937]/80 bg-[#111827]/70 px-2 py-1.5"
                      title={summary.loadPhases.durationDesc}
                    >
                      <div className="text-[9.5px] uppercase text-[#9CA3AF]">Duration</div>
                      <div className="metric-num font-semibold text-[#F9FAFB]">
                        {run.durationMinutes} min
                      </div>
                      {summary.loadPhases.compactLabel && (
                        <div className="metric-num mt-0.5 text-[9.5px] text-[#9CA3AF]">
                          {summary.loadPhases.compactLabel}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[10.5px] text-[#9CA3AF]">
                  <span>
                    RT SLA:{' '}
                    <strong className="metric-num text-[#D1D5DB]">
                      {rtSlaEnabled ? `${rtMetricLabel} ≤ ${run.sla.p95Ms.toLocaleString()} ms` : 'Informational'}
                    </strong>
                  </span>
                  <span>
                    Error SLA:{' '}
                    <strong className="metric-num text-[#D1D5DB]">
                      {errSlaEnabled ? `≤ ${run.sla.errorRatePct}%` : 'Disabled'}
                    </strong>
                  </span>
                </div>
              </div>
            </div>

            {/* Card 3: Apdex User Experience Distribution */}
            <div className="rounded-md border border-[#1F2937] bg-[#0B0F19]/70 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#F9FAFB]">
                  <Gauge className="h-3.5 w-3.5 text-[#06B6D4]" />
                  Apdex User Experience
                </span>
                <span className="metric-num text-[11px] font-semibold text-[#F9FAFB]">
                  {summary.apdex.score.toFixed(2)}{' '}
                  <span className="text-[#9CA3AF] font-normal">({summary.apdex.rating})</span>
                </span>
              </div>

              <div className="flex h-2 w-full overflow-hidden rounded-full bg-[#1F2937]">
                {summary.apdex.satisfiedPct > 0 && (
                  <div
                    className="h-full bg-[#10B981]"
                    style={{ width: `${summary.apdex.satisfiedPct}%` }}
                    title={`Satisfied (<= T): ${summary.apdex.satisfied.toLocaleString()} (${summary.apdex.satisfiedPct}%)`}
                  />
                )}
                {summary.apdex.toleratingPct > 0 && (
                  <div
                    className="h-full bg-[#F59E0B]"
                    style={{ width: `${summary.apdex.toleratingPct}%` }}
                    title={`Tolerating (T–4T): ${summary.apdex.tolerating.toLocaleString()} (${summary.apdex.toleratingPct}%)`}
                  />
                )}
                {summary.apdex.frustratedPct > 0 && (
                  <div
                    className="h-full bg-[#EF4444]"
                    style={{ width: `${summary.apdex.frustratedPct}%` }}
                    title={`Frustrated (>4T or Error): ${summary.apdex.frustrated.toLocaleString()} (${summary.apdex.frustratedPct}%)`}
                  />
                )}
              </div>

              <div className="grid grid-cols-3 gap-1.5 text-[10.5px] metric-num">
                <div>
                  <div className="text-[#10B981] font-semibold">Satisfied {summary.apdex.satisfiedPct}%</div>
                  <div className="text-[10px] text-[#9CA3AF]">{summary.apdex.satisfied.toLocaleString()} reqs</div>
                </div>
                <div className="text-center">
                  <div className="text-[#F59E0B] font-semibold">Tolerating {summary.apdex.toleratingPct}%</div>
                  <div className="text-[10px] text-[#9CA3AF]">{summary.apdex.tolerating.toLocaleString()} reqs</div>
                </div>
                <div className="text-right">
                  <div className="text-[#EF4444] font-semibold">Frustrated {summary.apdex.frustratedPct}%</div>
                  <div className="text-[10px] text-[#9CA3AF]">{summary.apdex.frustrated.toLocaleString()} reqs</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
