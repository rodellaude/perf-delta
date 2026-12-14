/**
 * Deterministic 0ms Executive Summary & Apdex Calculator (`dashboard-ui/src/utils/executiveSummary.ts`)
 *
 * Synthesizes an instant 2-paragraph stakeholder summary, SLA verdict, Next Steps,
 * and Apdex distribution directly from the active scoped run + baseline (zero LLM calls).
 * Used as the live default and fallback whenever no Admin-saved AI summary exists for a scope.
 */
import { ApdexSummary, PerformanceTestRun } from '../types/performance';

export interface LoadPhaseBreakdown {
  hasBreakdown: boolean;
  totalMinutes: number;
  rampUpMinutes: number;
  sustainedMinutes: number;
  rampDownMinutes: number;
  peakVUs: number;
  /** Human-readable duration phrase for AI prompts & tooltips */
  durationDesc: string;
  /** Compact sub-label for the Duration stat tile (e.g. "29m ramp · 61m peak") */
  compactLabel: string | null;
}

export interface ExecutiveSummaryResult {
  overallStatus: 'PASS' | 'FAIL' | 'INFO';
  paragraph1: string;
  paragraph2: string;
  paragraphs: string[];
  nextSteps: string[];
  apdex: ApdexSummary;
  loadPhases: LoadPhaseBreakdown;
  breachedEndpointsCount: number;
  slowestEndpoint: { name: string; p95: number; sla: number } | null;
}

export function computeLoadPhases(run: PerformanceTestRun): LoadPhaseBreakdown {
  const totalMin = Number.isFinite(run.durationMinutes) && run.durationMinutes > 0 ? run.durationMinutes : 0;
  const peakVUs = Math.max(0, Math.round(run.summary.peakVUs || 0));
  const ts = run.timeSeries || [];

  const fmtMin = (m: number): string =>
    totalMin >= 10 ? String(Math.round(m)) : String(Number(m.toFixed(1)));

  if (ts.length < 3 || peakVUs <= 0 || totalMin <= 0) {
    return {
      hasBreakdown: false,
      totalMinutes: totalMin,
      rampUpMinutes: 0,
      sustainedMinutes: totalMin,
      rampDownMinutes: 0,
      peakVUs,
      durationDesc: `${totalMin} minutes`,
      compactLabel: null,
    };
  }

  const vus = ts.map((p) => Number(p.vus) || 0);
  const maxVu = Math.max(...vus, 0);
  if (maxVu <= 0) {
    return {
      hasBreakdown: false,
      totalMinutes: totalMin,
      rampUpMinutes: 0,
      sustainedMinutes: totalMin,
      rampDownMinutes: 0,
      peakVUs,
      durationDesc: `${totalMin} minutes`,
      compactLabel: null,
    };
  }

  // Use 98% peak to mark the end of ramp-up (falls back to 95% if peak is a single spike),
  // and 95% peak for the end of steady-state so minor 1–4% VU jitter doesn't trigger false ramp-down.
  const highCount = vus.filter((v) => v >= maxVu * 0.98).length;
  const rampThreshold = highCount >= 2 ? maxVu * 0.98 : maxVu * 0.95;
  const steadyFloor = maxVu * 0.95;

  const firstSteadyIdx = Math.max(
    0,
    vus.findIndex((v) => v >= rampThreshold)
  );
  let lastSteadyIdx = vus.length - 1;
  for (let i = vus.length - 1; i >= firstSteadyIdx; i--) {
    if (vus[i] >= steadyFloor) {
      lastSteadyIdx = i;
      break;
    }
  }

  const tStart = ts[0]?.epochMs;
  const tFirst = ts[firstSteadyIdx]?.epochMs;
  const tLast = ts[lastSteadyIdx]?.epochMs;
  const tEnd = ts[ts.length - 1]?.epochMs;
  const useEpoch =
    Number.isFinite(tStart) &&
    Number.isFinite(tFirst) &&
    Number.isFinite(tLast) &&
    Number.isFinite(tEnd) &&
    tEnd > tStart;

  const span = useEpoch ? tEnd - tStart : Math.max(ts.length - 1, 1);
  const rawRampUp = ((useEpoch ? tFirst - tStart : firstSteadyIdx) / span) * totalMin;
  const rawRampDown = ((useEpoch ? tEnd - tLast : ts.length - 1 - lastSteadyIdx) / span) * totalMin;

  let rampUpMinutes: number;
  let rampDownMinutes: number;
  let sustainedMinutes: number;

  if (totalMin >= 10) {
    const totalRounded = Math.round(totalMin);
    rampUpMinutes = Math.max(0, Math.round(rawRampUp));
    rampDownMinutes = Math.max(0, Math.round(rawRampDown));
    sustainedMinutes = Math.max(0, totalRounded - rampUpMinutes - rampDownMinutes);
  } else {
    const totalRounded = Number(totalMin.toFixed(1));
    rampUpMinutes = Math.max(0, Number(rawRampUp.toFixed(1)));
    rampDownMinutes = Math.max(0, Number(rawRampDown.toFixed(1)));
    sustainedMinutes = Math.max(0, Number((totalRounded - rampUpMinutes - rampDownMinutes).toFixed(1)));
  }

  const minPhase = totalMin >= 10 ? 1 : 0.2;
  const hasRampUp = rampUpMinutes >= minPhase;
  const hasSustained = sustainedMinutes >= minPhase;
  const hasRampDown = rampDownMinutes >= minPhase;

  if (hasRampUp && hasSustained) {
    const downDesc = hasRampDown ? `, ${fmtMin(rampDownMinutes)} min ramp-down` : '';
    const downCompact = hasRampDown ? ` · ${fmtMin(rampDownMinutes)}m down` : '';
    return {
      hasBreakdown: true,
      totalMinutes: totalMin,
      rampUpMinutes,
      sustainedMinutes,
      rampDownMinutes: hasRampDown ? rampDownMinutes : 0,
      peakVUs,
      durationDesc: `${fmtMin(totalMin)} minutes (${fmtMin(rampUpMinutes)} min ramp-up to ${peakVUs.toLocaleString()} peak VUs, ${fmtMin(sustainedMinutes)} min sustained${downDesc})`,
      compactLabel: `${fmtMin(rampUpMinutes)}m ramp · ${fmtMin(sustainedMinutes)}m peak${downCompact}`,
    };
  }

  if (hasRampUp && !hasSustained) {
    return {
      hasBreakdown: true,
      totalMinutes: totalMin,
      rampUpMinutes: totalMin,
      sustainedMinutes: 0,
      rampDownMinutes: 0,
      peakVUs,
      durationDesc: `${fmtMin(totalMin)} minutes (continuous ramp-up to ${peakVUs.toLocaleString()} peak VUs)`,
      compactLabel: `ramp to ${peakVUs.toLocaleString()} VUs`,
    };
  }

  return {
    hasBreakdown: false,
    totalMinutes: totalMin,
    rampUpMinutes: 0,
    sustainedMinutes: totalMin,
    rampDownMinutes: 0,
    peakVUs,
    durationDesc: `${fmtMin(totalMin)} minutes (sustained ${peakVUs.toLocaleString()} VUs)`,
    compactLabel: null,
  };
}

export function computeFallbackApdex(run: PerformanceTestRun): ApdexSummary {
  if (run.apdex && run.apdex.total > 0) return run.apdex;
  let satisfied = 0;
  let tolerating = 0;
  let frustrated = 0;
  for (const ep of run.endpoints) {
    const t = ep.slaP95Ms || run.sla.p95Ms || 3000;
    const errs = Math.round((ep.errorPct / 100) * ep.samples);
    const ok = Math.max(0, ep.samples - errs);
    frustrated += errs;
    if (ep.p95 <= t) {
      satisfied += ok;
    } else if (ep.p95 <= 4 * t) {
      tolerating += ok;
    } else {
      frustrated += ok;
    }
  }
  const total = Math.max(satisfied + tolerating + frustrated, 1);
  const score = Number(((satisfied + 0.5 * tolerating) / total).toFixed(2));
  const rating =
    score >= 0.94
      ? 'Excellent'
      : score >= 0.85
      ? 'Good'
      : score >= 0.7
      ? 'Fair'
      : score >= 0.5
      ? 'Poor'
      : 'Unacceptable';
  return {
    score,
    rating,
    satisfied,
    tolerating,
    frustrated,
    total: satisfied + tolerating + frustrated,
    satisfiedPct: Number(((satisfied / total) * 100).toFixed(1)),
    toleratingPct: Number(((tolerating / total) * 100).toFixed(1)),
    frustratedPct: Number(((frustrated / total) * 100).toFixed(1)),
  };
}

export function fmtExecMs(v: number): string {
  if (!Number.isFinite(v)) return '0';
  if (Math.abs(v) >= 100) {
    return Math.round(v).toLocaleString();
  }
  return Number.isInteger(v)
    ? v.toLocaleString()
    : Number(v.toFixed(1)).toLocaleString(undefined, { maximumFractionDigits: 1 });
}

export function fmtExecTps(tps: number, samples?: number): string {
  if (samples !== undefined && samples > 0 && tps < 0.005) {
    return `<0.01 TPS (${samples.toLocaleString()} samples)`;
  }
  return `${tps.toFixed(2)} TPS`;
}

function shortenUrlPath(rawUrl?: string): string {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    return u.pathname || rawUrl;
  } catch {
    return rawUrl.length > 60 ? `${rawUrl.slice(0, 57)}...` : rawUrl;
  }
}

export function synthesizeExecutiveSummary(
  run: PerformanceTestRun,
  baselineRun: PerformanceTestRun | null,
  selectedApp: string,
  extraBaselines: PerformanceTestRun[] = []
): ExecutiveSummaryResult {
  const apdex = computeFallbackApdex(run);
  const rtEnabled = run.sla.rtEnabled !== false;
  const errEnabled = run.sla.errorEnabled !== false;
  const showOverall = run.sla.showOverallStatus !== false && (rtEnabled || errEnabled);

  // `run` is already scoped by `applyGlobalScope()` in App.tsx, so use its endpoints & scenarios directly.
  const scopedEps = run.endpoints;
  const scopedScens = run.scenarios || [];

  const rtBreachedEps = scopedEps.filter((ep) =>
    ep.rtBreached !== undefined
      ? ep.rtBreached
      : rtEnabled && ep.p95 > (ep.slaP95Ms || run.sla.p95Ms)
  );
  const errBreachedEps = scopedEps.filter((ep) =>
    ep.errorBreached !== undefined
      ? ep.errorBreached
      : errEnabled && ep.errorPct > run.sla.errorRatePct
  );
  const breachedEpsSet = new Set<string>([
    ...rtBreachedEps.map((e) => e.endpoint),
    ...errBreachedEps.map((e) => e.endpoint),
  ]);
  const sortedByLatency = [...scopedEps].sort((a, b) => b.p95 - a.p95);
  const worst = sortedByLatency[0] || null;

  const baseEpMap = new Map<string, number>();
  if (baselineRun) {
    for (const ep of baselineRun.endpoints) {
      baseEpMap.set(`${ep.appName || ''}|${ep.scenario || ''}|${ep.endpoint}`, ep.p95);
      if (!baseEpMap.has(ep.endpoint)) baseEpMap.set(ep.endpoint, ep.p95);
    }
  }

  const isP90 = (run.sla.rtMetric || 'p95').toLowerCase() === 'p90';
  const getRunRt = (r: PerformanceTestRun): number =>
    isP90 ? (r.summary.p90ResponseTimeMs ?? r.summary.p95ResponseTimeMs) : r.summary.p95ResponseTimeMs;

  const rtFailed = rtEnabled && (rtBreachedEps.length > 0 || getRunRt(run) > run.sla.p95Ms);
  const errFailed = errEnabled && (errBreachedEps.length > 0 || run.summary.errorRatePct > run.sla.errorRatePct);
  const overallStatus: 'PASS' | 'FAIL' | 'INFO' = !showOverall
    ? 'INFO'
    : rtFailed || errFailed
    ? 'FAIL'
    : 'PASS';

  const testTitle = run.name.replace(/^\[Vault\]\s*/i, '').replace(/\s*#[^\s]+$/, '').trim() || run.name;
  const runDate = run.startedAt ? run.startedAt.slice(0, 10) : new Date().toISOString().slice(0, 10);
  const rtMetric = isP90 ? 'P90' : 'P95';
  const curRunRt = getRunRt(run);
  const validBases = [
    ...(baselineRun && getRunRt(baselineRun) > 0 ? [baselineRun] : []),
    ...extraBaselines.filter((b) => b.id !== baselineRun?.id && getRunRt(b) > 0),
  ];
  const primaryValidBase = validBases[0] || null;
  const cleanBaseId = primaryValidBase ? primaryValidBase.id.replace(/^vault-[a-z0-9_]+-/i, '') : null;

  const breachSummaryPhrase = (() => {
    const parts: string[] = [];
    if (rtEnabled) {
      parts.push(`**${rtBreachedEps.length} ${rtMetric} ${rtBreachedEps.length === 1 ? 'breach' : 'breaches'}**`);
    }
    if (errEnabled && errBreachedEps.length > 0) {
      parts.push(`**${errBreachedEps.length} error SLA ${errBreachedEps.length === 1 ? 'breach' : 'breaches'}**`);
    }
    return parts.length > 0 ? ` with ${parts.join(' and ')} recorded` : '';
  })();

  const cleanEndpointName = (ep: string) => ep.replace(/\s*\(\s*\)\s*$/g, '').trim();

  const p95CompPhrase = (() => {
    const curP95 = fmtExecMs(curRunRt);
    if (validBases.length === 0) {
      return `overall **${rtMetric}** sat at **${curP95} ms**${breachSummaryPhrase}`;
    }
    if (validBases.length > 1) {
      const comps = validBases.map((b) => {
        const bId = b.id.replace(/^vault-[a-z0-9_]+-/i, '');
        const bRt = getRunRt(b);
        const pct = ((curRunRt - bRt) / bRt) * 100;
        const sign = pct > 0 ? '+' : '';
        return `**${sign}${pct.toFixed(1)}%** vs **#${bId}** (**${fmtExecMs(bRt)} ms**)`;
      });
      return `overall **${rtMetric}** sat at **${curP95} ms** (${comps.join(', ')})${breachSummaryPhrase}`;
    }
    const baseRt = getRunRt(primaryValidBase!);
    const diffPct = ((curRunRt - baseRt) / baseRt) * 100;
    const sign = diffPct > 0 ? '+' : '';
    const qualifier =
      diffPct <= -5
        ? 'faster than'
        : diffPct >= 5
        ? 'slower than'
        : Math.abs(diffPct) <= 2.5
        ? 'virtually unchanged from'
        : diffPct > 0
        ? 'slightly up on'
        : 'slightly faster than';
    return `overall **${rtMetric}** sat at **${curP95} ms** — ${qualifier} baseline **#${cleanBaseId}** (**${fmtExecMs(baseRt)} ms**, **${sign}${diffPct.toFixed(1)}%**)${breachSummaryPhrase}`;
  })();

  const scopeSuffix =
    selectedApp && selectedApp !== 'ALL' && selectedApp !== 'Full Run'
      ? ` (filtered to **${selectedApp}**)`
      : '';

  const baseDiffPct =
    primaryValidBase && getRunRt(primaryValidBase) > 0
      ? ((curRunRt - getRunRt(primaryValidBase)) / getRunRt(primaryValidBase)) * 100
      : 0;

  const blufLead =
    overallStatus === 'FAIL'
      ? `The **${testTitle}** run on **${runDate}** hit SLA breaches and needs attention (**FAIL**, **Apdex ${apdex.score.toFixed(2)} — ${apdex.rating}**).`
      : run.summary.errorRatePct >= 1 || baseDiffPct >= 10
      ? `The **${testTitle}** run on **${runDate}** completed with a few latency or error watch items (**${overallStatus}**, **Apdex ${apdex.score.toFixed(2)} — ${apdex.rating}**).`
      : `The **${testTitle}** run on **${runDate}** held up cleanly (**${overallStatus}**, **Apdex ${apdex.score.toFixed(2)} — ${apdex.rating}**).`;

  const loadPhases = computeLoadPhases(run);
  const fmtPhaseMin = (m: number) =>
    loadPhases.totalMinutes >= 10 ? String(Math.round(m)) : String(Number(m.toFixed(1)));
  const minPhase = loadPhases.totalMinutes >= 10 ? 1 : 0.2;

  const workloadLead = (() => {
    if (run.summary.peakVUs <= 0) {
      return `Over **${run.durationMinutes} minutes**${scopeSuffix}`;
    }
    if (loadPhases.hasBreakdown && loadPhases.sustainedMinutes >= minPhase) {
      const rampDownPart =
        loadPhases.rampDownMinutes >= minPhase
          ? `, **${fmtPhaseMin(loadPhases.rampDownMinutes)} min ramp-down**`
          : '';
      return `Over **${fmtPhaseMin(loadPhases.totalMinutes)} minutes** (**${fmtPhaseMin(loadPhases.rampUpMinutes)} min ramp-up** to **${run.summary.peakVUs.toLocaleString()} peak VUs**, **${fmtPhaseMin(loadPhases.sustainedMinutes)} min sustained**${rampDownPart})${scopeSuffix}`;
    }
    if (loadPhases.hasBreakdown) {
      return `Ramping up to **${run.summary.peakVUs.toLocaleString()} peak VUs** over **${fmtPhaseMin(loadPhases.totalMinutes)} minutes**${scopeSuffix}`;
    }
    return `Sustaining **${run.summary.peakVUs.toLocaleString()} VUs** for **${run.durationMinutes} minutes**${scopeSuffix}`;
  })();
  const paragraph1 = `${blufLead} ${workloadLead}, the system handled **${run.summary.totalRequests.toLocaleString()} requests** at **${run.summary.avgThroughputRps.toFixed(2)} TPS** with **${run.summary.errorRatePct.toFixed(2)}% errors**, and ${p95CompPhrase}.`;

  // Build AI-parity nested bullet sections
  const paragraphs: string[] = [paragraph1];

  interface ScenDeltaItem {
    name: string;
    samples: number;
    p95: number;
    baseP95?: number;
    pct?: number;
    tps: number;
    errPct: number;
    baseErrPct?: number;
    errBreached: boolean;
  }

  const improved: ScenDeltaItem[] = [];
  const stable: ScenDeltaItem[] = [];
  const regressedOrErr: ScenDeltaItem[] = [];
  const unmatched: ScenDeltaItem[] = [];

  if (baselineRun && scopedScens.length > 0) {
    const baseScenMap = new Map<string, { p95: number; errorPct: number }>();
    for (const bs of baselineRun.scenarios || []) {
      baseScenMap.set(`${bs.appName}|${bs.scenario}`, { p95: bs.p95, errorPct: bs.errorPct });
      if (!baseScenMap.has(bs.scenario)) baseScenMap.set(bs.scenario, { p95: bs.p95, errorPct: bs.errorPct });
    }

    for (const sc of scopedScens) {
      const baseSc = baseScenMap.get(`${sc.appName}|${sc.scenario}`) ?? baseScenMap.get(sc.scenario);
      const errBreached =
        (errEnabled && sc.errorPct > run.sla.errorRatePct) ||
        (baseSc !== undefined && sc.errorPct - baseSc.errorPct >= 0.5);

      if (baseSc && baseSc.p95 > 0) {
        const pct = ((sc.p95 - baseSc.p95) / baseSc.p95) * 100;
        const item: ScenDeltaItem = {
          name: sc.scenario,
          samples: sc.samples,
          p95: sc.p95,
          baseP95: baseSc.p95,
          pct,
          tps: sc.throughput,
          errPct: sc.errorPct,
          baseErrPct: baseSc.errorPct,
          errBreached,
        };
        if (errBreached || pct >= 5) {
          regressedOrErr.push(item);
        } else if (pct <= -5) {
          improved.push(item);
        } else {
          stable.push(item);
        }
      } else {
        const item: ScenDeltaItem = {
          name: sc.scenario,
          samples: sc.samples,
          p95: sc.p95,
          tps: sc.throughput,
          errPct: sc.errorPct,
          errBreached,
        };
        if (errBreached) {
          regressedOrErr.push(item);
        } else {
          unmatched.push(item);
        }
      }
    }

    improved.sort((a, b) => (a.pct ?? 0) - (b.pct ?? 0));
    regressedOrErr.sort((a, b) => {
      if (a.errBreached !== b.errBreached) return a.errBreached ? -1 : 1;
      return (b.pct ?? 0) - (a.pct ?? 0);
    });
    stable.sort((a, b) => b.tps - a.tps || b.samples - a.samples);

    if (improved.length > 0) {
      paragraphs.push('- **What Improved:**');
      for (const it of improved.slice(0, 6)) {
        paragraphs.push(
          `  - **${it.name}** got **${Math.abs(it.pct ?? 0).toFixed(1)}% faster** — P95 dropped to **${fmtExecMs(it.p95)} ms** (from **${fmtExecMs(it.baseP95 ?? 0)} ms**), at ${fmtExecTps(it.tps, it.samples)} and **${it.errPct.toFixed(2)}%** errors.`
        );
      }
    }

    if (stable.length >= 4) {
      const minP95 = Math.min(...stable.map((s) => s.p95));
      const maxP95 = Math.max(...stable.map((s) => s.p95));
      const lead = stable
        .slice(0, 2)
        .map((s) => {
          const sign = (s.pct ?? 0) > 0 ? '+' : '';
          return `**${s.name}** (**${fmtExecMs(s.p95)} ms**, **${sign}${(s.pct ?? 0).toFixed(1)}%**, ${fmtExecTps(s.tps, s.samples)})`;
        })
        .join(' and ');
      paragraphs.push('- **What Held Steady:**');
      paragraphs.push(
        `  - **${stable.length} user journeys** stayed within ±5% of baseline **#${cleanBaseId}** (**${fmtExecMs(minP95)}–${fmtExecMs(maxP95)} ms** P95) with clean error rates, led by ${lead}.`
      );
    } else if (stable.length > 0) {
      paragraphs.push('- **What Held Steady:**');
      for (const it of stable) {
        const sign = (it.pct ?? 0) > 0 ? '+' : '';
        paragraphs.push(
          `  - **${it.name}** held steady at **${fmtExecMs(it.p95)} ms** P95 (**${sign}${(it.pct ?? 0).toFixed(1)}%** vs **${fmtExecMs(it.baseP95 ?? 0)} ms**), ${fmtExecTps(it.tps, it.samples)}, **${it.errPct.toFixed(2)}%** errors.`
        );
      }
    }

    if (unmatched.length > 0) {
      const topUnmatched = [...unmatched]
        .sort((a, b) => b.samples - a.samples)
        .slice(0, 3)
        .map((u) => `**${u.name}** (**${fmtExecMs(u.p95)} ms**, ${fmtExecTps(u.tps, u.samples)})`)
        .join(', ');
      paragraphs.push('- **Unmatched Journeys (No Baseline Equivalent):**');
      paragraphs.push(
        `  - **${unmatched.length} ${unmatched.length === 1 ? 'journey' : 'journeys'}** had no exact thread-group name match in **#${cleanBaseId}** (including ${topUnmatched}).`
      );
    }
  } else if (scopedScens.length > 0) {
    // Standalone run (no baseline)
    paragraphs.push('- **Key User Journeys (P95):**');
    for (const sc of [...scopedScens].sort((a, b) => b.p95 - a.p95).slice(0, 6)) {
      paragraphs.push(
        `  - **${sc.scenario}:** P95 **${fmtExecMs(sc.p95)} ms**, ${fmtExecTps(sc.throughput, sc.samples)}, ${sc.errorPct.toFixed(2)}% error rate`
      );
    }
  }

  // What to Watch (Regressions, Outliers & SLA Breaches)
  if (regressedOrErr.length > 0 || worst || rtBreachedEps.length > 0) {
    paragraphs.push('- **What to Watch:**');
    for (const it of regressedOrErr.slice(0, 6)) {
      const deltaText =
        it.baseP95 !== undefined && it.pct !== undefined
          ? ` (**${it.pct > 0 ? '+' : ''}${it.pct.toFixed(1)}%** vs **${fmtExecMs(it.baseP95)} ms**)`
          : '';
      const lowSampleNote = it.samples < 30 ? ` — low volume (**${it.samples} samples**)` : '';
      const errTag = it.errBreached
        ? ` — **${it.errPct.toFixed(2)}% errors** (above **${run.sla.errorRatePct}%** SLA)`
        : '';
      paragraphs.push(
        `  - **${it.name}** slowed to **${fmtExecMs(it.p95)} ms** P95${deltaText} at ${fmtExecTps(it.tps, it.samples)}${lowSampleNote}${errTag}.`
      );
    }
    if (worst) {
      const worstBase =
        baseEpMap.get(`${worst.appName || ''}|${worst.scenario || ''}|${worst.endpoint}`) ??
        baseEpMap.get(worst.endpoint);
      const worstDelta =
        worstBase && worstBase > 0
          ? ` (**${worst.p95 - worstBase > 0 ? '+' : ''}${(((worst.p95 - worstBase) / worstBase) * 100).toFixed(1)}%** vs **${fmtExecMs(worstBase)} ms**)`
          : '';
      const advisoryNote =
        overallStatus === 'INFO' && worst.p95 > worst.slaP95Ms
          ? ' — advisory target (INFO mode)'
          : '';
      paragraphs.push(
        `  - Slowest transaction was **${cleanEndpointName(worst.endpoint)}** at **${fmtExecMs(worst.p95)} ms** ${rtMetric}${worstDelta} vs the **${worst.slaP95Ms.toLocaleString()} ms** target${advisoryNote}.`
      );
    }
    const otherRtBreaches = rtBreachedEps
      .filter((e) => !worst || e.endpoint !== worst.endpoint)
      .sort((a, b) => b.p95 - a.p95)
      .slice(0, 3);
    for (const br of otherRtBreaches) {
      paragraphs.push(
        `  - **${cleanEndpointName(br.endpoint)}** also breached ${rtMetric} SLA at **${fmtExecMs(br.p95)} ms** vs **${br.slaP95Ms.toLocaleString()} ms**.`
      );
    }
  }

  // Errors
  if (run.summary.failedRequests === 0 && (!run.errorDetails || run.errorDetails.length === 0) && run.httpErrors.length === 0) {
    paragraphs.push(`- **Errors (0.00%):** Clean run — **0 errors** across all requests.`);
  } else if (run.errorDetails && run.errorDetails.length > 0) {
    paragraphs.push(`- **Errors (${run.summary.errorRatePct.toFixed(2)}%):**`);
    for (const d of run.errorDetails.slice(0, 5)) {
      const pathStr = shortenUrlPath(d.url);
      const reason = d.failureMessage || d.responseMessage || 'Request failed';
      const cleanEp = cleanEndpointName(d.endpoint);
      const scenPart = d.scenario ? ` in **${d.scenario}**` : '';
      paragraphs.push(
        `  - **${d.count.toLocaleString()} × HTTP ${d.responseCode}** (${reason}) on **${cleanEp}**${scenPart}${pathStr ? ` (\`${pathStr}\`)` : ''}.`
      );
    }
  } else {
    paragraphs.push(`- **Errors (${run.summary.errorRatePct.toFixed(2)}%):**`);
    for (const e of run.httpErrors.slice(0, 4)) {
      paragraphs.push(
        `  - **${e.count.toLocaleString()} × HTTP ${e.code}** (${e.label}, ${e.percentage.toFixed(1)}% of errors).`
      );
    }
  }

  const paragraph2 =
    worst
      ? `Slowest outlier was **${worst.endpoint}** at **${fmtExecMs(worst.p95)} ms** (Apdex **${apdex.score.toFixed(2)} — ${apdex.rating}**).`
      : `Overall Apdex user experience scored **${apdex.score.toFixed(2)} (${apdex.rating})**.`;

  // 3 Targeted British-English Next Steps (with inline bolding)
  const nextSteps: string[] = [];
  if (regressedOrErr.length > 0 && worst) {
    nextSteps.push(
      `Investigate **${regressedOrErr[0].name}**${regressedOrErr[0].pct !== undefined ? ` (**${regressedOrErr[0].pct > 0 ? '+' : ''}${regressedOrErr[0].pct.toFixed(1)}%**)` : ''} and the slowest outlier transaction **${worst.endpoint}** (**${fmtExecMs(worst.p95)} ms** ${rtMetric}) first to isolate backend bottlenecks.`
    );
  } else if (worst) {
    nextSteps.push(
      `Prioritise profiling **${worst.endpoint}** (**${fmtExecMs(worst.p95)} ms** ${rtMetric} vs **${worst.slaP95Ms.toLocaleString()} ms** target) in server/APM traces to identify slow queries, payload bloat, or downstream waits.`
    );
  }

  if (run.summary.failedRequests > 0) {
    const topDetail = run.errorDetails?.[0];
    const topHttp = run.httpErrors[0];
    if (topDetail) {
      nextSteps.push(
        `Review application logs, APM traces, and upstream gateway health around the **HTTP ${topDetail.responseCode}** failures on **${topDetail.endpoint}** (**${topDetail.count.toLocaleString()}** ${topDetail.count === 1 ? 'occurrence' : 'occurrences'}) to confirm the root cause.`
      );
    } else if (topHttp) {
      nextSteps.push(
        `Review server logs and upstream health metrics for the **${run.summary.failedRequests.toLocaleString()}** failed requests (led by **HTTP ${topHttp.code} — ${topHttp.label}**) to isolate the underlying cause.`
      );
    }
  } else {
    nextSteps.push(
      `Review server/APM telemetry and backend traces for the slowest transactions to confirm whether latency is driven by application processing, downstream calls, or infrastructure saturation.`
    );
  }

  nextSteps.push(
    run.summary.peakVUs > 0
      ? `Re-run the **${testTitle}** test under the same **${run.summary.peakVUs.toLocaleString()} virtual users** workload for **${run.durationMinutes} minutes** after any changes to verify latency and error stability.`
      : `Re-run the **${testTitle}** test for **${run.durationMinutes} minutes** after any changes to verify latency and error stability.`
  );

  return {
    overallStatus,
    paragraph1,
    paragraph2,
    paragraphs,
    nextSteps,
    apdex,
    loadPhases,
    breachedEndpointsCount: breachedEpsSet.size,
    slowestEndpoint: worst ? { name: worst.endpoint, p95: worst.p95, sla: worst.slaP95Ms } : null,
  };
}
