/**
 * Deterministic 0ms Executive Summary & Apdex Calculator (`dashboard-ui/src/utils/executiveSummary.ts`)
 *
 * Synthesizes an instant 2-paragraph stakeholder summary, SLA verdict, Next Steps,
 * and Apdex distribution directly from the active scoped run + baseline (zero LLM calls).
 * Used as the live default and fallback whenever no Admin-saved AI summary exists for a scope.
 */
import { ApdexSummary, PerformanceTestRun } from '../types/performance';

export interface ExecutiveSummaryResult {
  overallStatus: 'PASS' | 'FAIL' | 'INFO';
  paragraph1: string;
  paragraph2: string;
  paragraphs: string[];
  nextSteps: string[];
  apdex: ApdexSummary;
  breachedEndpointsCount: number;
  slowestEndpoint: { name: string; p95: number; sla: number } | null;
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

  const rtFailed = rtEnabled && (rtBreachedEps.length > 0 || run.summary.p95ResponseTimeMs > run.sla.p95Ms);
  const errFailed = errEnabled && (errBreachedEps.length > 0 || run.summary.errorRatePct > run.sla.errorRatePct);
  const overallStatus: 'PASS' | 'FAIL' | 'INFO' = !showOverall
    ? 'INFO'
    : rtFailed || errFailed
    ? 'FAIL'
    : 'PASS';

  const testTitle = run.name.replace(/^\[Vault\]\s*/i, '').replace(/\s*#[^\s]+$/, '').trim() || run.name;
  const runDate = run.startedAt ? run.startedAt.slice(0, 10) : new Date().toISOString().slice(0, 10);
  const rtMetric = (run.sla.rtMetric || 'p95').toUpperCase();
  const cleanBaseId = baselineRun ? baselineRun.id.replace(/^vault-[a-z]+-/i, '') : null;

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

  const p95CompSentence = (() => {
    const curP95 = fmtExecMs(run.summary.p95ResponseTimeMs);
    if (!baselineRun || baselineRun.summary.p95ResponseTimeMs <= 0) {
      return `Overall **${rtMetric}** latency was **${curP95} ms**${breachSummaryPhrase}.`;
    }
    const allBases = [baselineRun, ...extraBaselines.filter((b) => b.id !== baselineRun.id && b.summary.p95ResponseTimeMs > 0)];
    if (allBases.length > 1) {
      const comps = allBases.map((b) => {
        const bId = b.id.replace(/^vault-[a-z]+-/i, '');
        const pct = ((run.summary.p95ResponseTimeMs - b.summary.p95ResponseTimeMs) / b.summary.p95ResponseTimeMs) * 100;
        const sign = pct > 0 ? '+' : '';
        return `**${sign}${pct.toFixed(1)}%** vs **#${bId}** (**${fmtExecMs(b.summary.p95ResponseTimeMs)} ms**)`;
      });
      return `Overall **${rtMetric}** latency reached **${curP95} ms** (${comps.join(', ')})${breachSummaryPhrase}.`;
    }
    const diffPct =
      ((run.summary.p95ResponseTimeMs - baselineRun.summary.p95ResponseTimeMs) /
        baselineRun.summary.p95ResponseTimeMs) *
      100;
    const sign = diffPct > 0 ? '+' : '';
    const qualifier =
      diffPct <= -5
        ? 'a notable improvement'
        : diffPct >= 5
        ? 'a regression'
        : diffPct > 0.5
        ? 'a slight increase'
        : diffPct < -0.5
        ? 'a slight improvement'
        : 'broadly unchanged';
    return `Overall **${rtMetric}** latency reached **${curP95} ms**, ${qualifier} (**${sign}${diffPct.toFixed(1)}%**) compared with baseline run **#${cleanBaseId}** (**${fmtExecMs(baselineRun.summary.p95ResponseTimeMs)} ms**)${breachSummaryPhrase}.`;
  })();

  const scopeSuffix =
    selectedApp && selectedApp !== 'ALL' && selectedApp !== 'Full Run'
      ? ` (filtered scope: **${selectedApp}**)`
      : '';

  const paragraph1 = `The **${testTitle}** test on **${runDate}** ran **${run.summary.peakVUs.toLocaleString()} virtual users** for **${run.durationMinutes} minutes**${scopeSuffix}, sustaining an average throughput of **${run.summary.avgThroughputRps.toFixed(2)} TPS** across **${run.summary.totalRequests.toLocaleString()} requests** with a **${run.summary.errorRatePct.toFixed(2)}% error rate**. ${p95CompSentence}`;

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
      paragraphs.push('- **Improved:**');
      for (const it of improved.slice(0, 6)) {
        paragraphs.push(
          `  - **${it.name}:** P95 **${fmtExecMs(it.p95)} ms** (**${(it.pct ?? 0).toFixed(1)}%** vs baseline **${fmtExecMs(it.baseP95 ?? 0)} ms**), ${fmtExecTps(it.tps, it.samples)}, ${it.errPct.toFixed(2)}% error rate`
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
      paragraphs.push('- **Broadly Stable:**');
      paragraphs.push(
        `  - **${stable.length} user journeys** remained within ±5% of baseline **#${cleanBaseId}** (P95 range **${fmtExecMs(minP95)}–${fmtExecMs(maxP95)} ms**) with clean error rates, led by ${lead}.`
      );
    } else if (stable.length > 0) {
      paragraphs.push('- **Broadly Stable:**');
      for (const it of stable) {
        const sign = (it.pct ?? 0) > 0 ? '+' : '';
        paragraphs.push(
          `  - **${it.name}:** P95 **${fmtExecMs(it.p95)} ms** (**${sign}${(it.pct ?? 0).toFixed(1)}%** vs baseline **${fmtExecMs(it.baseP95 ?? 0)} ms**), ${fmtExecTps(it.tps, it.samples)}, ${it.errPct.toFixed(2)}% error rate`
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

  // Regressions & SLA Breaches
  if (regressedOrErr.length > 0 || worst || rtBreachedEps.length > 0) {
    paragraphs.push('- **Regressions & SLA Breaches:**');
    for (const it of regressedOrErr.slice(0, 6)) {
      const deltaText =
        it.baseP95 !== undefined && it.pct !== undefined
          ? ` (**${it.pct > 0 ? '+' : ''}${it.pct.toFixed(1)}%** vs baseline **${fmtExecMs(it.baseP95)} ms**)`
          : '';
      const errTag = it.errBreached
        ? ` — **${it.errPct.toFixed(2)}% error rate** (exceeds **${run.sla.errorRatePct}%** SLA)`
        : `, ${it.errPct.toFixed(2)}% error rate`;
      paragraphs.push(
        `  - **${it.name}:** P95 **${fmtExecMs(it.p95)} ms**${deltaText}, ${fmtExecTps(it.tps, it.samples)}${errTag}`
      );
    }
    if (worst) {
      const worstBase =
        baseEpMap.get(`${worst.appName || ''}|${worst.scenario || ''}|${worst.endpoint}`) ??
        baseEpMap.get(worst.endpoint);
      const worstDelta =
        worstBase && worstBase > 0
          ? `, **${worst.p95 - worstBase > 0 ? '+' : ''}${(((worst.p95 - worstBase) / worstBase) * 100).toFixed(1)}%** vs baseline **${fmtExecMs(worstBase)} ms**`
          : '';
      paragraphs.push(
        `  - Slowest outlier transaction: **${worst.endpoint}** at **${fmtExecMs(worst.p95)} ms** (${rtMetric} vs **${worst.slaP95Ms.toLocaleString()} ms** target${worstDelta})`
      );
    }
    const otherRtBreaches = rtBreachedEps
      .filter((e) => !worst || e.endpoint !== worst.endpoint)
      .sort((a, b) => b.p95 - a.p95)
      .slice(0, 3);
    for (const br of otherRtBreaches) {
      paragraphs.push(
        `  - Additional ${rtMetric} SLA breach: **${br.endpoint}** at **${fmtExecMs(br.p95)} ms** vs **${br.slaP95Ms.toLocaleString()} ms** target`
      );
    }
  }

  // Error Summary
  if (run.summary.failedRequests === 0 && (!run.errorDetails || run.errorDetails.length === 0) && run.httpErrors.length === 0) {
    paragraphs.push(`- **Error Summary (0.00% Error Rate):** **0 errors** occurred across all monitored transactions.`);
  } else if (run.errorDetails && run.errorDetails.length > 0) {
    paragraphs.push(`- **Error Summary (${run.summary.errorRatePct.toFixed(2)}% Error Rate):**`);
    for (const d of run.errorDetails.slice(0, 5)) {
      const pathStr = shortenUrlPath(d.url);
      const reason = d.failureMessage || d.responseMessage || 'Request failed';
      paragraphs.push(
        `  - **${d.endpoint}** (${d.scenario || 'General'}): **${d.count.toLocaleString()}** ${d.count === 1 ? 'occurrence' : 'occurrences'} of **HTTP ${d.responseCode}** (${reason})${pathStr ? ` on \`${pathStr}\`` : ''}`
      );
    }
  } else {
    paragraphs.push(`- **Error Summary (${run.summary.errorRatePct.toFixed(2)}% Error Rate):**`);
    for (const e of run.httpErrors.slice(0, 4)) {
      paragraphs.push(
        `  - **HTTP ${e.code} — ${e.label}:** **${e.count.toLocaleString()}** errors (${e.percentage.toFixed(1)}% share)`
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
    `Re-run the **${testTitle}** test under the same **${run.summary.peakVUs.toLocaleString()} virtual users** workload for **${run.durationMinutes} minutes** after any changes to verify latency and error stability.`
  );

  return {
    overallStatus,
    paragraph1,
    paragraph2,
    paragraphs,
    nextSteps,
    apdex,
    breachedEndpointsCount: breachedEpsSet.size,
    slowestEndpoint: worst ? { name: worst.endpoint, p95: worst.p95, sla: worst.slaP95Ms } : null,
  };
}
